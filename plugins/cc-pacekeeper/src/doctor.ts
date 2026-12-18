import * as fs from 'fs';
import * as path from 'path';
import { configDir, configFile, configValidationIssues, loadConfig } from './config';
import { crashLogFile, readCrashLog } from './crash-log';
import { clampAutoCompact, parsePctOverride, parseWindowEnv, readAutoCompactEnabled, readContextTokens, readMostRecentModel, windowSettingsByScope } from './ctx-tokens';
import { MODEL_INFO_CACHE_FILE, resolveModelInfoAuth } from './model-info';
import { idleCompactionEnabled, keepaliveUseless, mainCacheTtl, readPromptCacheTtlSetting } from './cache-ttl';
import { listWaiters } from './idle-wait';
import { fuse, probeAll } from './presence';
import { transcriptPathForSession } from './resolve-root';
import { stateDir } from './state';
import { USAGE_ERROR_HINTS } from './thresholds';
import { getClaudeConfigDir } from './vendor/claude-config-dir';
import { DEFAULT_CONTEXT_WINDOW_SIZE } from './vendor/model-context';
import { fetchUsageData, getUsageCacheFileAgeSeconds, getUsageToken, readUsageCacheFile, USAGE_CACHE_FILE } from './vendor/usage-fetch';

export interface DoctorCheck {
    name: string;
    severity: 'ok' | 'warn' | 'fail';
    detail: string;
}

const GLYPH: Record<DoctorCheck['severity'], string> = { ok: '✓', warn: '⚠', fail: '✗' };

export function formatDoctorReport(checks: DoctorCheck[]): string {
    return checks.map(c => `${GLYPH[c.severity]} ${c.name} — ${c.detail}`).join('\n');
}

function writableDir(dir: string): boolean {
    try {
        fs.mkdirSync(dir, { recursive: true });
        const probe = path.join(dir, '.doctor-probe');
        fs.writeFileSync(probe, 'ok');
        fs.rmSync(probe);
        return true;
    } catch {
        return false;
    }
}

export async function runDoctor(opts: { network?: boolean; transcript?: string } = {}): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const cfg = loadConfig();

    // 1. Runtime. If this code runs at all, Bun resolved the deps; report versions.
    const bunV = (process.versions as Record<string, string | undefined>).bun;
    checks.push(bunV
        ? { name: 'runtime', severity: 'ok', detail: `bun ${bunV}` }
        : { name: 'runtime', severity: 'warn', detail: `not running under bun (${process.release.name} ${process.version}) — the shims expect bun` });

    // 2. Credentials.
    const credFile = path.join(getClaudeConfigDir(), '.credentials.json');
    const token = getUsageToken();
    if (token) {
        const source = fs.existsSync(credFile) ? credFile : 'macOS Keychain (service "Claude Code-credentials")';
        checks.push({ name: 'credentials', severity: 'ok', detail: `OAuth token found via ${source}` });
    } else {
        const apiKeyAuth = resolveModelInfoAuth(process.env, () => token);
        checks.push({
            name: 'credentials', severity: apiKeyAuth ? 'warn' : 'fail',
            detail: apiKeyAuth
                ? 'no OAuth token (5h/weekly meters off) but ANTHROPIC_API_KEY present — context windows still resolve'
                : `no OAuth token and no ANTHROPIC_API_KEY. ${USAGE_ERROR_HINTS['no-credentials']}`
        });
    }

    // 3. Usage cache (+ optional live fetch).
    const age = getUsageCacheFileAgeSeconds();
    const cached = readUsageCacheFile();
    if (opts.network && token) {
        const live = await fetchUsageData();
        checks.push(live.error
            ? { name: 'usage cache', severity: 'warn', detail: `live fetch failed: ${live.error} — ${USAGE_ERROR_HINTS[live.error]}` }
            : { name: 'usage cache', severity: 'ok', detail: `live fetch ok (5h ${live.sessionUsage ?? '?'}%, week ${live.weeklyUsage ?? '?'}%)` });
    } else if (cached && age !== null) {
        // cached.error is never written to disk today — defensive display only.
        checks.push({ name: 'usage cache', severity: 'ok', detail: `present, ${age}s old${cached.error ? `, last error: ${cached.error}` : ''}` });
    } else if (age !== null && cached === null) {
        checks.push({ name: 'usage cache', severity: 'fail', detail: `present (${age}s old) but unparseable — possible format drift after a Claude Code update. Delete it to re-fetch: rm ${USAGE_CACHE_FILE}` });
    } else {
        checks.push({ name: 'usage cache', severity: token ? 'warn' : 'fail', detail: 'never written — no successful usage fetch yet (run `doctor --network` to try one now)' });
    }

    // 4. Config validity.
    const issues = configValidationIssues();
    if (issues === null) checks.push({ name: 'config', severity: 'ok', detail: `no ${configFile()} — defaults in use` });
    else if (issues.length === 0) checks.push({ name: 'config', severity: 'ok', detail: `${configFile()} valid` });
    else checks.push({ name: 'config', severity: 'fail', detail: `invalid (ALL settings falling back to defaults): ${issues.join('; ')}` });

    // 5. Context-window override (improvement 6b: the override masks per-model windows).
    checks.push(cfg.context_window_size !== DEFAULT_CONTEXT_WINDOW_SIZE
        ? { name: 'context window override', severity: 'warn', detail: `context_window_size=${cfg.context_window_size} overrides EVERY model's fetched window — ctx% is wrong for models with a different window. Remove it from ${configFile()} unless intentional. (The default ${DEFAULT_CONTEXT_WINDOW_SIZE} means "no override".)` }
        : { name: 'context window override', severity: 'ok', detail: 'none — per-model windows from the API apply' });

    // 5b. Auto-compact window: the ctx% denominator follows Claude Code's own
    // compaction point, so whatever sets the window moves where "100%" sits.
    {
        const parts: string[] = [];
        const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
        const autoOn = readAutoCompactEnabled(projectDir);
        const size = (w: number | 'auto'): string => w === 'auto' ? 'auto' : String(clampAutoCompact(w));
        const fromEnv = parseWindowEnv(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
        if (fromEnv !== null) {
            parts.push(`CLAUDE_CODE_AUTO_COMPACT_WINDOW=${process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW} sets a window of ${size(fromEnv)} (at least 100000, and no larger than a model's own window) for every model; the settings files are not consulted.`);
        } else {
            // A Claude Code alias key ("opus", "sonnet") never matches: hooks carry full
            // model ids. Any other key can, a gateway's model id included.
            const isAlias = (id: string): boolean => /^(opus|sonnet|haiku|fable|mythos|best|default|opusplan)$/.test(id);
            const saved = windowSettingsByScope(projectDir).flatMap(s => {
                const items = [...[...s.perModel].filter(([id]) => !isAlias(id)).map(([id, w]) => `${id}=${size(w)}`), ...(s.topLevel !== null ? [`all models=${size(s.topLevel)}`] : [])];
                return items.length > 0 ? [`${s.file}: ${items.join(', ')}`] : [];
            });
            parts.push(saved.length > 0
                ? `saved windows, highest precedence first: ${saved.join('; ')}. For a model, the first file that names it or sets a size for all models decides.`
                : 'no window saved in the project-local, project or user settings.json.');
        }
        parts.push(autoOn
            ? 'Where no window applies: current native-1M models (Fable, Sonnet 5+, Haiku 5.5, Opus 4.7+) default to a 400K window on Claude Code 2.1.334+, and a session seen past 400K without compacting is treated as 1M until it compacts; other 1M windows are 1M; Sonnet 4.6, Opus 4.6 and native-1M models held at 200K compact 33K below it (~167K); other models compact at their full window.'
            : 'Auto-compaction is off (DISABLE_AUTO_COMPACT, DISABLE_COMPACT or autoCompactEnabled), so a session runs to its limit: where no window applies, 1M windows count to ~967K and other models to their full window. A window above is still applied as written.');
        parts.push('Compaction runs about 33K below the window (documented for 400K and 1M, seen live at 100K and 200K), and ctx% reads 100% there.');
        const pct = parsePctOverride(process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
        if (pct !== null) {
            parts.push(autoOn
                ? `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${pct}: compaction at ${pct}% of (the window minus 20K, inferred from live runs) when that is earlier, no effect on a model that compacts at its full limit, and native-1M models default to a 1M window${process.env.CLAUDE_CODE_REMOTE ? ' (not in a cloud session, which CLAUDE_CODE_REMOTE marks)' : ''}.`
                : `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${pct} is ignored while auto-compaction is off.`);
        }
        parts.push('Not visible to a hook, so not followed: the --autocompact flag, managed and server-managed settings, a --settings file, a size saved only to your claude.ai account, and a window Claude Code raises for a large system prompt. CLAUDE_CODE_AUTO_COMPACT_WINDOW changes where Claude Code itself compacts, for every model, and overrides /autocompact, the flag and the settings; pacekeeper follows it.');
        parts.push('On Claude Code 2.1.345+ the hooks report the real window (no 1M entitlement, Bedrock/Vertex at 200K) and pacekeeper uses it; on older versions set context_window_size in the plugin config or CLAUDE_CODE_DISABLE_1M_CONTEXT=1 if a 1M-capable model actually runs at 200K.');
        checks.push({ name: 'auto-compact window', severity: 'ok', detail: parts.join(' ') });
    }

    // 6. Model-info cache.
    try {
        const entries = Object.entries(JSON.parse(fs.readFileSync(MODEL_INFO_CACHE_FILE, 'utf8')) as Record<string, { max_input_tokens: number }>);
        checks.push({ name: 'model-info cache', severity: 'ok', detail: entries.length === 0 ? 'empty' : entries.map(([id, e]) => `${id}: ${e.max_input_tokens}`).join(', ') });
    } catch {
        checks.push({ name: 'model-info cache', severity: 'warn', detail: 'never written — context windows fall back to 200k until a model fetch succeeds' });
    }

    // 7. State dirs writable.
    const dirs = [stateDir(), configDir()];
    const bad = dirs.filter(d => !writableDir(d));
    checks.push(bad.length === 0
        ? { name: 'state dirs', severity: 'ok', detail: dirs.join(', ') }
        : { name: 'state dirs', severity: 'fail', detail: `not writable: ${bad.join(', ')}` });

    // 7b. Presence probes. Which signals this box actually offers, and the
    // fused verdict right now. Probes are Linux-only by design; everywhere else
    // detection falls back to the retroactive hook-gap signal, which is a
    // reduced capability rather than a fault.
    if (cfg.presence.enabled) {
        const signals = probeAll(cfg, Date.now());
        const presence = fuse(signals, null, cfg.presence.idle_minutes * 60_000);
        const summary = signals
            .map(s => `${s.name}:${s.state}${s.detail ? ` (${s.detail})` : ''}`)
            .join(', ');
        const allGone = signals.every(s => s.state === 'unavailable');
        checks.push({
            name: 'presence probes',
            severity: allGone ? 'warn' : 'ok',
            detail: allGone
                ? `no probes available — falling back to hook-gap detection only. ${summary}`
                : `state=${presence.state}; ${summary}`
        });
    } else {
        checks.push({ name: 'presence probes', severity: 'ok', detail: 'disabled in config' });
    }

    // 7c. Keepalive idle waiters (src/idle-wait.ts). A stale entry is a waiter
    // that died without cleaning up (e.g. SIGKILL): harmless, since liveness is
    // checked by pid, but listed so a "keepalive never fires" report has a lead.
    if (!cfg.keepalive.enabled) {
        checks.push({ name: 'keepalive waiter', severity: 'ok', detail: 'keepalive disabled in config' });
    } else {
        const waiters = listWaiters();
        const live = waiters.filter(w => w.alive);
        const sid = process.env.CLAUDE_CODE_SESSION_ID;
        const mine = sid ? (live.some(w => w.sessionId === sid) ? 'running for this session' : 'not running for this session') : null;
        checks.push({
            name: 'keepalive waiter', severity: 'ok',
            detail: [
                `${live.length} live, ${waiters.length - live.length} stale registry entr${waiters.length - live.length === 1 ? 'y' : 'ies'}`,
                mine,
                `fires after ${cfg.keepalive.interval_min}m idle${cfg.keepalive.require_pending ? ', only while a checkpoint lane or handoff is pending' : ''}`
            ].filter(Boolean).join('; ')
        });
    }

    // 7d. Prompt-cache TTL and idle compaction: both decide whether keepalive
    // pays. Settings are read from the current directory's project scope.
    {
        const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
        const { ttl, source } = mainCacheTtl(process.env, readPromptCacheTtlSetting(getClaudeConfigDir(), projectDir));
        const ttlText = ttl === 'default'
            ? '1 hour within plan usage, 5 minutes on usage credits or an API key (plan default)'
            : ttl === 'off' ? `prompt caching off (${source})` : `${ttl} (${source})`;
        checks.push({
            name: 'prompt cache TTL', severity: 'ok',
            detail: keepaliveUseless(ttl) && cfg.keepalive.enabled
                ? `${ttlText} — keepalive stays off: a ping every ${cfg.keepalive.interval_min}m cannot keep this cache warm`
                : ttlText
        });

        const idle = idleCompactionEnabled(process.env, getClaudeConfigDir(), projectDir);
        checks.push({
            name: 'idle compaction', severity: 'ok',
            detail: !idle
                ? 'off'
                : cfg.keepalive.enabled
                    ? `on (Claude Code default): it compacts a 200K+ conversation after ~1 hour idle on the 1-hour cache. Keepalive wakes the session every ~${cfg.keepalive.interval_min}m while work is pending, which likely keeps idle compaction from running (inferred from the docs, not tested). Keepalive keeps full context warm; idle compaction makes the next message cheap but summarises. Turn one off (keepalive.enabled, or idleCompaction in settings) to pick the other.`
                    : 'on (Claude Code default); keepalive is off, so idle compaction handles long idle sessions'
        });
    }

    // 8. Hook crashes (recorded by entrypoint catch handlers — see crash-log.ts).
    const crashes = readCrashLog();
    checks.push(crashes
        ? { name: 'hook crashes', severity: 'warn', detail: `${crashes.count} recorded; last: ${crashes.lastScript} at ${crashes.lastAt} — ${crashes.lastMessage}. Clear with: rm ${crashLogFile()}` }
        : { name: 'hook crashes', severity: 'ok', detail: 'none recorded' });

    // 9. Optional transcript-format probe: validates that Claude Code's
    //    transcript JSONL still has the shape our readers depend on.
    if (opts.transcript !== undefined) {
        const model = readMostRecentModel(opts.transcript);
        const tokens = readContextTokens(opts.transcript);
        if (model !== null || tokens !== null) {
            checks.push({ name: 'transcript format', severity: 'ok', detail: `parsed (model: ${model ?? 'n/a'}, ctx tokens: ${tokens?.contextLength ?? 'n/a'})` });
        } else {
            checks.push({ name: 'transcript format', severity: 'fail', detail: `could not extract model or usage from ${opts.transcript} — the transcript shape may have drifted (or the file is missing/empty). Meters relying on it degrade to defaults.` });
        }
    }

    // 10. Version skew: this copy vs the plugin manager's installed record.
    //     Mismatch usually means "update applied but Claude Code not restarted"
    //     or "running a dev checkout while an older install is active".
    try {
        const ownPkg = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', '.claude-plugin', 'plugin.json'), 'utf8')) as { version?: string };
        const installedRaw = JSON.parse(fs.readFileSync(path.join(getClaudeConfigDir(), 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, Array<{ version?: string }>> };
        const entry = Object.entries(installedRaw.plugins ?? {}).find(([k]) => k.startsWith('cc-pacekeeper@'));
        const installedVersion = entry?.[1]?.[0]?.version;
        if (!ownPkg.version || !installedVersion) {
            checks.push({ name: 'plugin version', severity: 'ok', detail: `this copy: ${ownPkg.version ?? '?'} (no installed record — dev checkout?)` });
        } else if (ownPkg.version === installedVersion) {
            checks.push({ name: 'plugin version', severity: 'ok', detail: `${ownPkg.version} (installed record matches)` });
        } else {
            checks.push({ name: 'plugin version', severity: 'warn', detail: `this copy is ${ownPkg.version} but the installed record says ${installedVersion} — restart Claude Code (or run \`claude plugin update cc-pacekeeper\`) so the running hooks match.` });
        }
    } catch {
        checks.push({ name: 'plugin version', severity: 'ok', detail: 'no installed-plugins record readable (dev checkout or non-standard install)' });
    }

    // 12. Session id visibility. The checkpoint CLI stamps session_id and finds
    // the transcript from CLAUDE_CODE_SESSION_ID, which Claude Code exports to
    // the Bash tool. Outside a session it is absent, which is expected.
    {
        const sid = process.env.CLAUDE_CODE_SESSION_ID?.trim();
        if (!sid) {
            checks.push({ name: 'session env', severity: 'warn', detail: 'CLAUDE_CODE_SESSION_ID not set — expected outside a Claude Code session; inside one, checkpoints would be saved without a session id or live context meter' });
        } else {
            const t = transcriptPathForSession(sid);
            checks.push(t
                ? { name: 'session env', severity: 'ok', detail: `CLAUDE_CODE_SESSION_ID=${sid}; transcript ${t}` }
                : { name: 'session env', severity: 'warn', detail: `CLAUDE_CODE_SESSION_ID=${sid} but no transcript found under ${getClaudeConfigDir()}/projects — context meter will be absent from checkpoints, and the id is not stamped (on \`--continue\`/\`--resume\` without an explicit id this variable can be the startup id rather than the resumed one)` });
        }
    }

    return checks;
}
