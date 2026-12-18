#!/usr/bin/env bun
import { bootstrapConfigIfMissing, isProjectDenied, loadConfig, type Config } from './config';
import { canonicalModelId, contextPercent, readAutoCompactEnabled, readContextTokens, readMostRecentModel, resolveSessionWindow } from './ctx-tokens';
import { emitAdditionalContext, emitEmpty, hookContextWindowSize, readStdinJson, type HookStdin } from './hook-io';
import { recordCrash } from './crash-log';
import { lookupRoot } from './resolve-root';
import { laneOf, listActive, newestSince } from './checkpoint';
import {
    computeSnapshot,
    formatArbitrageNudge,
    formatBridgeDirective,
    formatDirective,
    formatMeterSegment,
    formatStatusLine,
    formatUsageErrorNote,
    levelForMeter,
    usageErrorNoteToSurface,
    type MeterReading,
    type Snapshot
} from './thresholds';
import { keepaliveDirective, keepaliveStateFromCrons, scanLegacyKeepaliveCron, scanMarkerCreates, pingGate, legacyCronDeleteText, KEEPALIVE_MARKER } from './keepalive';
import { mainCacheTtl, readPromptCacheTtlSetting } from './cache-ttl';
import { getClaudeConfigDir } from './vendor/claude-config-dir';
import { isKeepaliveWakeNotification, isValidSessionId, isWaiterAlive, waiterCommand, WAITER_DESCRIPTION } from './idle-wait';
import { levelGt, peekLevel, shouldInjectAndRecord, stateKey, type Level, type Meter } from './state';
import { touchSession, updateSession, getSessionEntry, type SessionEntry } from './session-state';
import { detectAfkReturn, formatTimeSegment } from './timeline';
import { liveSessionCount } from './live-sessions';
import { awayDirective, awayRoutingDirective, onboardingDirective } from './channels';
import { isAway, isOnline } from './presence';
import { fetchUsageData, readUsageCacheFile } from './vendor/usage-fetch';
import type { UsageData } from './vendor/usage-types';
import { fetchAndCacheMaxInputTokens, readCachedMaxInputTokens } from './model-info';
import { budgetMarkdown } from './checkpoint-view';
import { recordClear, takeClear } from './clear-handoff';
import {
    effectivePause,
    formatPauseDirective,
    formatSubagentContract,
    listHandoffs,
    hasHandoff,
    RESUME_MARKER
} from './agent-budget';

/**
 * Checkpoints and handoffs are anchored by the CLI at the main repo root, so
 * every lookup here resolves the hook's cwd the same way. The probe costs four
 * `git rev-parse` calls (~50 ms), so it is memoized per cwd for the life of the
 * hook process and paid only when a lookup actually happens.
 *
 * `isProjectDenied` deliberately stays on the RAW cwd: the denylist is about
 * the directory the session runs in. The edge that buys is an OUT-OF-TREE
 * worktree of a denied project (`git worktree add ../secret-wt`), which is not
 * under the denied prefix and whose lookups then resolve to the denied main
 * root; an in-tree worktree (this repo's `.claude/worktrees/`) stays denied.
 */
let memoFor: string | undefined;
let cachedLookupRoot: string | undefined;
function lookupRootFor(cwd: string): string {
    if (memoFor !== cwd) {
        memoFor = cwd;
        cachedLookupRoot = lookupRoot(cwd);
    }
    return cachedLookupRoot!;
}

/** A prompt is a marker-triggered system prompt only if it STARTS with the
 * marker — text that merely QUOTES a marker (a pasted report, a subagent
 * notification) must pass through untouched (observed live: quoted keepalive
 * markers got real user messages suppressed). */
function promptStartsWithMarker(prompt: string | undefined, marker: string): boolean {
    return (prompt ?? '').trimStart().startsWith(marker);
}

/** One line, on the tick where a session's window switches from ~367K to ~967K. */
const WINDOW_RAISED_NOTE = '[pacekeeper] Context passed 400K without compacting, so this session is on a larger window: ctx is now measured against ~967K.';
const WINDOW_RAISED_AFTER_CRITICAL = ' A context-critical notice sent earlier no longer applies.';

async function main(): Promise<void> {
    const stdin = await readStdinJson();
    const event = stdin.hook_event_name ?? '';
    const cwd = stdin.cwd ?? process.cwd();
    const sessionId = stdin.session_id ?? 'unknown';
    // agent_id is present only inside subagent hook calls (any tool event, any
    // nesting depth) — its absence is how every main-only branch below (AFK,
    // idle/keepalive, arbitrage, SessionStart banner, auto-loop) tells itself
    // apart from a subagent tick. key is the agent-scoped state key: opaque to
    // state.ts/session-state.ts, but keeps a subagent's debounce/session entry
    // from being starved by (or clobbering) the main thread's shared session_id.
    const agentId = stdin.agent_id;
    const agentType = stdin.agent_type;

    // SessionEnd has a 1.5 s budget that a hook's own timeout does not raise,
    // so it returns before any usage, git or session-state work. The one config
    // read (for the denylist) creates nothing and costs about one file read.
    if (event === 'SessionEnd') {
        if (agentId === undefined && stdin.reason === 'clear' && !isProjectDenied(cwd, loadConfig())) {
            recordClear({ pid: process.env.CLAUDE_PID, sessionId: stdin.session_id ?? '', at: Date.now() });
        }
        emitEmpty();
        return;
    }
    const key = stateKey(sessionId, agentId);
    const isMainThread = agentId === undefined;

    bootstrapConfigIfMissing();
    const cfg = loadConfig();

    if (isProjectDenied(cwd, cfg)) {
        emitEmpty();
        return;
    }

    // A Stop/SubagentStop directive goes out as additionalContext, which re-opens
    // the turn under the same continuation cap as decision:block. When we're only
    // firing BECAUSE a prior directive re-opened the turn (stop_hook_active), Claude
    // has already seen it — re-injecting is the loop that ends in the harness's
    // "hook blocked the turn from ending N consecutive times" override. Stay silent.
    if (stdin.stop_hook_active && (event === 'Stop' || event === 'SubagentStop')) {
        emitEmpty();
        return;
    }

    if (event === 'SubagentStart') {
        emitAdditionalContext(event, await buildSubagentStartContext(stdin, cfg, sessionId, agentId, agentType));
        return;
    }

    if (event === 'SubagentStop') {
        emitAdditionalContext(event, buildSubagentStopContext(cfg, sessionId, agentId, lookupRootFor(cwd)));
        return;
    }

    // ── Keepalive turns are system events, not user activity. One arrives as
    //    the idle waiter's task-completion notification (or, from a legacy
    //    cron or the near-reset bridge's one-shot, as a prompt starting with
    //    the marker). Letting it fall through would overwrite lastEventAt
    //    (destroying the real idle-start time) and surface a bogus "you were
    //    away" line. Short-circuit before any state mutation so the turn is
    //    transparent to idle tracking. Main thread only — subagents never see
    //    UserPromptSubmit (no user prompts at that depth). ──
    if (isMainThread && event === 'UserPromptSubmit'
        && (isKeepaliveWakeNotification(stdin.prompt) || promptStartsWithMarker(stdin.prompt, KEEPALIVE_MARKER))) {
        emitAdditionalContext(event, keepaliveTurnGuidance(stdin, cfg, sessionId, cwd));
        return;
    }

    // ── Update per-session timeline state on every event. previousEventAt is
    //    the prior event's time, used to detect an AFK gap. Keyed by `key`
    //    (agent-scoped) so a subagent's timeline doesn't clobber or starve on
    //    the main thread's shared session_id. ──
    const nowMs = Date.now();
    const { previousEventAt, entry: sessionEntry } = touchSession(key, nowMs);

    // ── SessionStart: surface active checkpoint(s) + orphan handoffs if
    //    present, then continue. Main thread only — SubagentStart has its own
    //    early-return branch above. ──
    let sessionStartBlock = '';
    const isCompactStart = event === 'SessionStart' && stdin.source === 'compact';
    if (isMainThread && event === 'SessionStart') {
        // After a compaction the summary is all Claude has; hand it this
        // session's checkpoint body instead of a pointer to run `resume`.
        // After /clear: the checkpoint the cleared session saved, as a directive
        // to resume it; anything else (or nothing found) is the usual banner.
        const cleared = event === 'SessionStart' && stdin.source === 'clear' && cfg.checkpoint.resume_after_clear
            ? takeClear({ pid: process.env.CLAUDE_PID, now: nowMs })
            : null;
        sessionStartBlock = (cleared && buildClearContext(lookupRootFor(cwd), cfg.checkpoint_dir_name, cleared.sessionId, nowMs))
            || (isCompactStart
                ? buildPostCompactContext(lookupRootFor(cwd), cfg.checkpoint_dir_name, sessionEntry.sessionStartedAt, sessionId, nowMs)
                : buildSessionStartContext(lookupRootFor(cwd), cfg.checkpoint_dir_name));
        // One-time channel onboarding. SessionStart, not Stop: Stop fires every
        // turn-end, so the question would repeat all session. Not on a compact
        // start either — that is the same session, mid-work.
        const onboarding = isCompactStart ? null : onboardingDirective(cfg);
        if (onboarding) {
            sessionStartBlock = sessionStartBlock ? `${sessionStartBlock}\n\n${onboarding}` : onboarding;
        }
    }

    // ── Compute meters from cached usage + transcript. Hot path. The only API
    //    calls are a once-per-model context-window fetch on cache-miss (below)
    //    and, on SessionStart, a usage refetch when the cache is detectably
    //    stale (further below). ──
    // A subagent hook's transcript_path is the PARENT's, so the parent's
    // context is not the subagent's: agent ticks carry no ctx reading, and the
    // window code below (model fetch, the 400K raise memory) is main-thread only.
    let model: string | undefined;
    let ctxPct: number | null = null;
    let windowRaisedNote: string | null = null;
    if (isMainThread) {
        const rawCtx = stdin.transcript_path ? readContextTokens(stdin.transcript_path) : null;
        // Claude Code fires SessionStart(compact) before it flushes the
        // compact_boundary line (observed ~200 ms early). Until the boundary is the
        // newest entry, the transcript still describes the discarded conversation,
        // so on a compact start anything but a boundary reading is unknown.
        const ctxTokens = isCompactStart && !rawCtx?.fromCompactBoundary ? null : rawCtx;
        model = stdin.model
            ?? ctxTokens?.model
            ?? (stdin.transcript_path ? readMostRecentModel(stdin.transcript_path) : null)
            ?? undefined;

        // If we have a model id but no cached max_input_tokens yet, fetch it now so
        // this tick reports an accurate context %. One accurate tick beats one wrong
        // one, and the fetch happens at most once per model (the cache is eternal).
        // This must run for every event, not just SessionStart: a model first seen
        // mid-session (a model switch, or a resume/compact SessionStart that omits
        // `model`) would otherwise stay on the 200k fallback for the rest of the
        // session. The PostToolUse refresh also populates this cache in the
        // background, but this guarantees correctness on the very next tick.
        // The harness-reported window (tool/Stop hooks), else the last one it
        // reported for this session and model.
        const reportedWindow = hookContextWindowSize(stdin);
        const storedWindow = sessionEntry.harnessContextWindow;
        const harnessWindow = reportedWindow
            ?? (model && storedWindow?.model === model ? storedWindow.size : undefined);
        if (model && reportedWindow !== undefined
            && (storedWindow?.model !== model || storedWindow.size !== reportedWindow)) {
            updateSession(key, nowMs, { harnessContextWindow: { model, size: reportedWindow } });
        }
        if (model && harnessWindow === undefined && readCachedMaxInputTokens(model) === null) {
            try { await fetchAndCacheMaxInputTokens(model); } catch { /* fall through to 200k */ }
        }

        // Claude Code's `auto` window on a native-1M model is 400K (2.1.334+), but
        // some sessions on auto still run to 1M (a resume already past 400K, a
        // scheduled task, an older Claude Code, a size the hook cannot see). A
        // reading past 400K with no compaction proves it. The session remembers
        // that for its model until it compacts, so a reading that later dips under
        // 400K without a compaction does not flip the meter back.
        const modelKey = model ? canonicalModelId(model) : undefined;
        const wasRaised = modelKey !== undefined && sessionEntry.autoWindowRaised === modelKey
            && !isCompactStart && ctxTokens?.fromCompactBoundary !== true;
        const sessionWindow = resolveSessionWindow(model, cfg.context_window_size, harnessWindow, ctxTokens, wasRaised, process.env.CLAUDE_PROJECT_DIR ?? cwd);
        const raisedFor = sessionWindow.raised ? modelKey : undefined;
        if (sessionEntry.autoWindowRaised !== raisedFor) updateSession(key, nowMs, { autoWindowRaised: raisedFor });
        // Once per raise, held until a tick that is not a Stop (a Stop that
        // carries context re-opens the turn). A critical notice sent on the
        // 367K scale no longer holds, but only say so if one was sent.
        const stored = sessionEntry.windowRaisedNote;
        const pending = raisedFor === undefined ? undefined
            : !wasRaised ? (sessionEntry.ctxAutoSaveArmed ? 'after-critical' as const : 'plain' as const) : stored;
        let remaining = pending;
        if (pending !== undefined && event !== 'Stop') {
            windowRaisedNote = WINDOW_RAISED_NOTE + (pending === 'after-critical' ? WINDOW_RAISED_AFTER_CRITICAL : '');
            remaining = undefined;
        }
        if (remaining !== stored) updateSession(key, nowMs, { windowRaisedNote: remaining });
        const usableWindow = sessionWindow.tokens;
        ctxPct = ctxTokens ? contextPercent(ctxTokens.contextLength, usableWindow) : null;
    }

    let usage: UsageData | null = readUsageCacheFile({ verifyTokenHash: event === 'SessionStart' });
    if (event === 'SessionStart' && (usage === null || hasStaleReset(usage))) {
        // Last block ended while no Claude session was running, so nothing
        // refreshed the cache. Force a synchronous refetch before computing
        // the snapshot — SessionStart fires once, latency is acceptable.
        // For users with no credentials the cache never exists, so this
        // re-runs each SessionStart — bounded by the fetch timeout and
        // acceptable at session granularity.
        try {
            usage = await fetchUsageData();
        } catch {
            // computeSnapshot will drop stale-reset readings.
        }
    }

    const snap = computeSnapshot({ contextPercent: ctxPct, usage }, cfg);

    // ── [Improvement 2] Once-per-session usage-unavailability note.
    //    usage.error can only be non-null on the SessionStart tick that ran
    //    the synchronous fetch above (the disk cache is never written
    //    error-shaped), so this is SessionStart-only by construction; the
    //    session-state gate additionally debounces repeat SessionStarts
    //    (resume/compact). Main thread only. ──
    let usageErrorNote: string | null = null;
    if (isMainThread && event === 'SessionStart') {
        const errKind = usageErrorNoteToSurface(usage, sessionEntry);
        if (errKind) {
            usageErrorNote = formatUsageErrorNote(errKind);
            updateSession(key, nowMs, { usageErrorSurfaced: errKind });
        }
    }

    // ── Decide injection based on event type. ──
    const nowSec = Math.floor(Date.now() / 1000);
    let injection = '';

    // ── [G4] ctx auto-save, crossing-based re-arm. Runs on every event for
    //    both main thread and subagents (each has its own key/entry), ahead of
    //    the per-event branches so it can fold into whichever injection they
    //    produce. Fires once per climb: arm when ctx crosses into critical,
    //    disarm once a later tick sees ctx back below warn (compaction ran). ──
    let ctxAutoSaveDirective: string | null = null;
    {
        const ctxReading = snap.readings.find(r => r.meter === 'context');
        const armed = sessionEntry.ctxAutoSaveArmed ?? false;
        if (isCompactStart && armed) {
            // The compaction ran: whatever armed the directive is gone, and the
            // reading that would normally disarm it is unknown on this tick.
            // The auto-loop below must not re-arm on this tick either.
            updateSession(key, nowMs, { ctxAutoSaveArmed: false });
        }
        if (ctxReading && ctxReading.level === 'critical' && !armed) {
            // The window resolution above reads the settings files on every
            // main-thread tick; this repeats that read, only on the rare tick
            // that actually fires the directive.
            ctxAutoSaveDirective = formatCtxAutoSaveDirective(snap, {
                mainThread: isMainThread,
                autoCompact: readAutoCompactEnabled(process.env.CLAUDE_PROJECT_DIR ?? cwd),
                resumeMode: cfg.checkpoint.resume_mode,
                resumeAfterClear: cfg.checkpoint.resume_after_clear
            });
            updateSession(key, nowMs, { ctxAutoSaveArmed: true });
        } else if (ctxReading && ctxReading.level !== 'warn' && ctxReading.level !== 'critical' && armed) {
            updateSession(key, nowMs, { ctxAutoSaveArmed: false });
        }
    }

    // ── Auto-loop (main thread only): autonomous block renewal. Fires once
    //    per block (idempotency keyed on the block's own resetsAt, not time)
    //    when 5h reaches five_hour_pct. Takes precedence over the bridge/
    //    checkpoint directives on this same tick — one save covers everything,
    //    and only the 5h path arms a wake. ──
    let autoDirective: string | null = null;
    if (isMainThread && cfg.auto.enabled) {
        const five = snap.readings.find(r => r.meter === 'five_hour');
        const resetKey = blockResetKey(five?.resetsAt);
        if (five && !five.stale && five.percent >= cfg.auto.five_hour_pct && resetKey
            && sessionEntry.lastAutoFireResetAt !== resetKey) {
            autoDirective = formatAutoLoopDirective(snap, cfg, five.resetsAt!);
            // Arming belongs to the ctx climb, which a compact start has just
            // ended; this directive's own save instruction stands either way.
            updateSession(key, nowMs, { lastAutoFireResetAt: resetKey, ...(isCompactStart ? {} : { ctxAutoSaveArmed: true }) });
            ctxAutoSaveDirective = null; // combined into autoDirective already
        }
    }

    if (event === 'SessionStart') {
        // Always-allow snapshot at notify+ on SessionStart so Claude knows where it stands.
        if (snap.maxLevel !== 'none') {
            injection = formatStatusLine(snap);
            // Update debounce state without spamming.
            updateAllDebounce(key, snap, nowSec, cfg.debounce_seconds);
        }
        if (usageErrorNote) {
            injection = [injection, usageErrorNote].filter(s => s !== '').join('\n\n');
        }
    } else if (event === 'UserPromptSubmit') {
        // RESUME_MARKER prompts are the real work trigger after an auto-wake:
        // NOT suppressed like keepalive pings — inject fresh orientation
        // (meters + active lane + pending handoffs) instead of the normal
        // per-prompt heartbeat.
        if (isMainThread && promptStartsWithMarker(stdin.prompt, RESUME_MARKER)) {
            injection = buildResumeOrientation(lookupRootFor(cwd), cfg, snap);
        } else {
            // Always inject the combined time + meter line, plus any AFK-return note
            // and any debounced warn/critical directive. This is the per-prompt
            // heartbeat: the user sees where time and budget stand every turn.
            const afk = afkLine(key, previousEventAt, sessionEntry, nowMs, cfg);
            const directive = autoDirective ?? ctxAutoSaveDirective ?? directiveIfEscalated(key, snap, nowSec, nowMs, cwd, cfg, sessionEntry);
            const extras: string[] = [];
            // No keepalive handling on a real prompt: the chain self-terminates at
            // ping-fire time, so there is nothing to cancel here.
            const arb = isMainThread ? formatArbitrageNudge(snap, model) : null;
            if (arb) extras.push(arb);
            injection = composeLine(nowMs, sessionEntry, snap, cfg, afk, directive, extras);
            // A real prompt ends the idle window: drop the keepalive idle anchor.
            const keepalive = sessionEntry.keepalive?.idleSince !== undefined
                ? { ...sessionEntry.keepalive, idleSince: undefined }
                : sessionEntry.keepalive;
            updateSession(key, nowMs, { lastTimestampInjectedAt: nowMs, keepalive });
        }
    } else if (event === 'PreToolUse') {
        if (isMainThread) {
            // Dispatch advisory: caution (never deny) before spawning a subagent
            // when 5h is already at warn+ — the tree below would inherit a
            // budget that's already tight.
            const dispatchNote = (stdin.tool_name === 'Agent' || stdin.tool_name === 'Task')
                ? formatDispatchAdvisory(snap)
                : null;

            // Inject the time+status line only once per `time.tool_tick_min` to
            // keep tool-loop overhead minimal; warn/critical directives still
            // fire on their own debounce regardless of the tick gate.
            const lastInj = sessionEntry.lastTimestampInjectedAt ?? 0;
            const tickDue = nowMs - lastInj >= cfg.time.tool_tick_min * 60000;
            const directive = autoDirective ?? ctxAutoSaveDirective ?? directiveIfEscalated(key, snap, nowSec, nowMs, cwd, cfg, sessionEntry);
            if (tickDue) {
                injection = composeLine(nowMs, sessionEntry, snap, cfg, null, directive);
                updateSession(key, nowMs, { lastTimestampInjectedAt: nowMs });
            } else if (directive) {
                injection = directive;
            }
            if (dispatchNote) {
                injection = [injection, dispatchNote].filter(s => s && s.trim() !== '').join('\n\n');
            }
        } else {
            // Subagent PreToolUse: compact tick line, agent-keyed debounce.
            // Escalation (at/above effective pause, or any meter critical)
            // replaces the compact line with the pause directive.
            const blockPctAtStart = sessionEntry.blockPctAtStart;
            const five = snap.readings.find(r => r.meter === 'five_hour');
            const pausePct = blockPctAtStart !== undefined ? effectivePause(cfg, blockPctAtStart) : cfg.auto.subagent_pause_pct;
            // A stale reading carries the ENDED block's percent — pausing on
            // it would kill fresh-block agents at what is really ~0% usage.
            const shouldEscalate = snap.maxLevel === 'critical'
                || (five !== undefined && !five.stale && five.percent >= pausePct);
            const lastInj = sessionEntry.lastTimestampInjectedAt ?? 0;
            const tickDue = nowMs - lastInj >= cfg.time.tool_tick_min * 60000;
            if (shouldEscalate) {
                injection = formatPauseDirective(snap, agentId!, pausePct);
            } else if (tickDue) {
                injection = formatSubagentTickLine(snap, pausePct);
                updateSession(key, nowMs, { lastTimestampInjectedAt: nowMs });
            }
        }
    } else if (event === 'Stop') {
        const stopLines: string[] = [];
        if (autoDirective) stopLines.push(autoDirective);
        else if (ctxAutoSaveDirective) stopLines.push(ctxAutoSaveDirective);
        // If any meter is currently at warn+ AND last-injected level for any meter
        // shows an escalation persisted, give a soft end-of-turn reminder. Don't
        // re-fire every turn — debounce same-level.
        // Post-auto-fire, the 5h meter no longer warrants the end-of-turn
        // "consider saving" reminder — the save already happened this block.
        const autoFired = autoFiredThisBlock(sessionEntry, snap);
        const escalated = snap.readings.some(r => {
            if (r.level !== 'warn' && r.level !== 'critical') return false;
            if (r.meter === 'five_hour' && autoFired) return false;
            // The level is already recorded in debounce state by earlier hooks this turn.
            return peekLevel(key, r.meter) === r.level;
        });
        if (escalated && stopLines.length === 0) {
            const fireMeters = applyDebounce(key, snap, nowSec, cfg.debounce_seconds);
            // Once-per-level coverage: even if the debounce timer elapsed, stay
            // silent unless some escalated meter now exceeds what a prior reminder
            // or a this-block checkpoint already covers. Shares the same
            // reminderCoverage marker as directiveIfEscalated, so a reminder
            // already fired on this turn's PreToolUse won't repeat here.
            const toFire = reminderMetersToFire(sessionEntry, snap, cwd, cfg);
            if (fireMeters.length > 0 && toFire.length > 0) {
                recordReminderFired(key, nowMs, sessionEntry, toFire);
                stopLines.push(
                    formatStatusLine(snap),
                    '',
                    'End-of-turn reminder: limits remain elevated. Consider saving a checkpoint via /cc-pacekeeper:checkpoint save before starting the next big step.'
                );
            }
        }
        // Away-routing (Issue 2): a STANDING, episode-scoped instruction to route
        // substantive replies to the preferred channel while the user is away.
        // Decoupled from limits and pending-work — it fires on the mere fact of
        // absence, once per away episode, and clears when presence returns. Main
        // thread only: subagents have no presence of their own.
        if (isMainThread) {
            if (isOnline()) {
                // Episode ended — re-arm for the next departure. Only an explicit
                // `online` clears it; `unknown` must not (isOnline guards that).
                if (sessionEntry.awayRouteSurfaced) {
                    updateSession(key, nowMs, { awayRouteSurfaced: false });
                }
            } else if (isAway() && !sessionEntry.awayRouteSurfaced) {
                const routing = awayRoutingDirective(cfg);
                if (routing) {
                    if (stopLines.length > 0) stopLines.push('');
                    stopLines.push(routing);
                    updateSession(key, nowMs, { awayRouteSurfaced: true });
                }
            }
        }

        // Away notification. Only when the user is actually absent (the monitor
        // writes the verdict; no probing on the hot path), something is pending
        // that would still be running without them, and a limit has escalated.
        // Walking away from an idle session with nothing to report is not worth
        // a message.
        if (escalated && isAway()) {
            const pending = listActive(lookupRootFor(cwd), cfg.checkpoint_dir_name).length > 0
                || listHandoffs(lookupRootFor(cwd), cfg.checkpoint_dir_name).length > 0;
            if (pending) {
                const away = awayDirective(cfg, snap.readings
                    // `stale` readings are last-known values from an ended
                    // block — display-only, never a basis for waking the user.
                    .filter(r => !r.stale && (r.level === 'warn' || r.level === 'critical'))
                    .map(r => ({ reason: `${r.meter} is at ${r.level} (${Math.round(r.percent)}%)` })));
                if (away) {
                    if (stopLines.length > 0) stopLines.push('');
                    stopLines.push(away);
                }
            }
        }

        // Stop fires at every turn-end. Ensure an idle waiter runs (and a
        // legacy keepalive cron is deleted) — idempotently, so it emits at most
        // once per interval, not every turn. Main thread only: subagents have no
        // idle concept of their own. Debounced hook-side too: if Claude ignores
        // the directive (no waiter starts), keepaliveDirective alone would
        // re-emit on every single Stop forever, so also gate on time since the
        // last actual emission.
        // Don't re-arm a job that the give-up path just tore down: while
        // keepalive.idleSince shows idleness past max_idle_hours, the teardown
        // turn's own Stop would otherwise immediately re-emit the start
        // directive (no waiter is alive after the give-up turn), looping
        // start → give-up → restart for as long as the user is away.
        // The next real prompt clears idleSince and re-enables keepalive.
        if (isMainThread) {
            const idleSince = sessionEntry.keepalive?.idleSince;
            const gaveUp = idleSince !== undefined
                && nowMs - idleSince > cfg.keepalive.max_idle_hours * 3600_000;
            if (stdin.transcript_path && !gaveUp && isValidSessionId(sessionId)) {
                const lastDirectiveAt = sessionEntry.lastKeepaliveDirectiveAt ?? 0;
                const debounceDue = nowMs - lastDirectiveAt >= cfg.keepalive.interval_min * 60_000;
                if (debounceDue) {
                    const hasPendingWork = listActive(lookupRootFor(cwd), cfg.checkpoint_dir_name).length > 0
                        || listHandoffs(lookupRootFor(cwd), cfg.checkpoint_dir_name).length > 0;
                    const ka = keepaliveDirective({
                        cfg, snap, hasPendingWork,
                        waiterAlive: isWaiterAlive(sessionId),
                        // Harness registry first (survives /clear + resume); transcript scan as fallback.
                        legacyCron: keepaliveStateFromCrons(stdin.session_crons, KEEPALIVE_MARKER) ?? scanLegacyKeepaliveCron(stdin.transcript_path),
                        waiter: { command: waiterCommand(sessionId), description: WAITER_DESCRIPTION },
                        cacheTtl: configuredCacheTtl(cwd),
                        unattended: isUnattended()
                    });
                    if (ka.directive) {
                        if (stopLines.length > 0) stopLines.push('');
                        stopLines.push(ka.directive);
                        updateSession(key, nowMs, { lastKeepaliveDirectiveAt: nowMs });
                    }
                }
            }
        }
        if (stopLines.length > 0) injection = stopLines.join('\n');
    }

    const fullText = [sessionStartBlock, windowRaisedNote, injection].filter(s => s && s.trim() !== '').join('\n\n');

    if (fullText.trim() === '') {
        emitEmpty();
    } else {
        emitAdditionalContext(event || 'UnknownEvent', fullText);
    }
}

/** The main conversation's configured prompt-cache TTL (env + settings). */
function configuredCacheTtl(cwd: string) {
    const setting = readPromptCacheTtlSetting(getClaudeConfigDir(), process.env.CLAUDE_PROJECT_DIR ?? cwd);
    return mainCacheTtl(process.env, setting).ttl;
}

/**
 * Claude Code sets CLAUDE_CODE_SESSION_ATTENDED on every hook: '1' in the
 * terminal, the desktop app and VS Code, '0' in `claude -p` and SDK runs, set
 * afresh for a run started inside another session. Undocumented (observed on
 * 2.1.345 to 2.1.352; the app and VS Code through their entrypoint names), so
 * only an explicit '0' counts: without it keepalive works as if attended.
 */
function isUnattended(): boolean {
    return process.env.CLAUDE_CODE_SESSION_ATTENDED === '0';
}

/**
 * Guidance for a keepalive turn (see the UserPromptSubmit short-circuit in
 * main). Reads the session entry and stamps only keepalive.idleSince.
 *
 * - User active (the waiter cannot fire then, but a legacy cron or a duplicate
 *   waiter's early exit can): one cheap word. Never a hook block — Claude Code
 *   always shows a block, and the desktop app pushes it to every device.
 * - Idle: restart the waiter in this same turn, so Stop needn't re-open it.
 * - Idle past max_idle_hours: one word, no restart; the next real prompt
 *   clears idleSince and Stop re-arms.
 */
function keepaliveTurnGuidance(stdin: HookStdin, cfg: ReturnType<typeof loadConfig>, sessionId: string, cwd: string): string {
    const entry = getSessionEntry(sessionId);
    if (!entry) return '';
    const nowMs = Date.now();
    const legacy = stdin.transcript_path ? scanLegacyKeepaliveCron(stdin.transcript_path) : { hasPending: false };
    if (pingGate(nowMs - entry.lastEventAt, cfg) === 'block') {
        const lines = [`${KEEPALIVE_MARKER} Keepalive turn while the user is active. Reply with a single word; start no waiter.`];
        if (legacy.hasPending) lines.push(legacyCronDeleteText(legacy));
        return lines.join('\n');
    }
    // Total idle accumulates across keepalive turns: each one ends in a Stop
    // that bumps lastEventAt, so the gap alone tops out around interval_min.
    // Anchor to the first idle moment instead.
    const idleSince = entry.keepalive?.idleSince ?? entry.lastEventAt;
    const idleMs = nowMs - idleSince;
    updateSession(sessionId, nowMs, { keepalive: { ...entry.keepalive, idleSince } });

    if (idleMs > cfg.keepalive.max_idle_hours * 3600_000) {
        const hours = Math.floor(idleMs / 3600_000);
        const idleLabel = hours >= 1 ? `${hours} hours` : `${Math.floor(idleMs / 60_000)} minutes`;
        const lines = [`${KEEPALIVE_MARKER} User has been idle over ${idleLabel}. Do NOT restart the idle waiter.`];
        if (legacy.hasPending) lines.push(legacyCronDeleteText(legacy));
        lines.push('Then reply with a single word.');
        return lines.join('\n');
    }

    const lines = [`${KEEPALIVE_MARKER} User idle ${Math.floor(idleMs / 60_000)}m — keepalive turn.`];
    if (isValidSessionId(sessionId)) {
        const root = lookupRootFor(cwd);
        const hasPendingWork = listActive(root, cfg.checkpoint_dir_name).length > 0
            || listHandoffs(root, cfg.checkpoint_dir_name).length > 0;
        const ka = keepaliveDirective({
            cfg, hasPendingWork,
            snap: computeSnapshot({ contextPercent: null, usage: readUsageCacheFile() }, cfg),
            waiterAlive: isWaiterAlive(sessionId),
            legacyCron: legacy,
            waiter: { command: waiterCommand(sessionId), description: WAITER_DESCRIPTION },
            cacheTtl: configuredCacheTtl(cwd),
            unattended: isUnattended()
        });
        if (ka.directive) {
            lines.push(ka.directive);
            updateSession(sessionId, nowMs, { lastKeepaliveDirectiveAt: nowMs });
        }
    }
    lines.push(lines.length > 1 ? 'Then reply with a single word.' : 'Reply with a single word.');
    return lines.join('\n');
}

/**
 * Build the combined `[pacekeeper]` heartbeat line: time segment + meter
 * segment, with an optional AFK-return note above and an optional warn/critical
 * directive below.
 */
function composeLine(
    nowMs: number,
    entry: SessionEntry,
    snap: ReturnType<typeof computeSnapshot>,
    cfg: ReturnType<typeof loadConfig>,
    afk: string | null,
    directive: string | null,
    extras: string[] = []
): string {
    const time = formatTimeSegment(nowMs, entry, cfg);
    const meters = formatMeterSegment(snap);
    const count = liveSessionCount();
    const live = (count !== null && count > 1) ? ` · ${count} live sessions sharing budget` : '';
    // Cumulative subagent burn this block, if any — approximate (parallel
    // subagent deltas overlap in wall-clock time), hence the tilde. Gated on
    // the accumulator belonging to the CURRENT block: a total carried across
    // a rollover describes the ended block (observed live: "agents ~54%"
    // still showing at 5h 3%).
    const five = snap.readings.find(r => r.meter === 'five_hour');
    const sameBlock = !five?.stale && blockResetKey(five?.resetsAt) !== undefined
        && entry.agentBurnResetAt === blockResetKey(five?.resetsAt);
    const burn = sameBlock && (entry.agentBurnPct ?? 0) > 0 ? ` · agents ~${Math.round(entry.agentBurnPct!)}%` : '';
    const head = meters ? `[pacekeeper] ${time} · ${meters}${burn}${live}` : `[pacekeeper] ${time}${burn}${live}`;
    const lines: string[] = [];
    if (afk) lines.push(afk);
    lines.push(head);
    if (directive) lines.push('', directive);
    for (const extra of extras) lines.push('', extra);
    return lines.join('\n');
}

/**
 * The AFK-return line, surfaced once per gap. Marks it surfaced in session
 * state so a later tick in the same idle window doesn't repeat it.
 */
function afkLine(
    sessionId: string,
    previousEventAt: number | null,
    entry: SessionEntry,
    nowMs: number,
    cfg: ReturnType<typeof loadConfig>
): string | null {
    if (previousEventAt === null) return null;
    const gap = nowMs - previousEventAt;
    const line = detectAfkReturn(gap, cfg);
    if (!line) return null;
    // Guard against double-surfacing within the same gap: only show if the
    // recorded afk marker doesn't already cover this away-window.
    if (entry.afk?.surfaced && entry.afk.awayFrom === previousEventAt) return null;
    updateSession(sessionId, nowMs, { afk: { awayFrom: previousEventAt, surfaced: true } });
    return line;
}

/**
 * Idempotency key for "once per 5h block": resetsAt rounded to the minute.
 * The usage API jitters the same block's resetsAt at sub-second precision
 * across fetches (observed live: 6 directive re-fires in one block), so any
 * per-block state must key on this, never the raw ISO string.
 */
function blockResetKey(resetsAt: string | undefined): string | undefined {
    if (!resetsAt) return undefined;
    const t = Date.parse(resetsAt);
    return Number.isFinite(t) ? String(Math.floor(t / 60_000)) : undefined;
}

/** True once the auto-renewal directive has fired for the CURRENT block —
 * the legacy ask-style checkpoint nudge is redundant noise after that (the
 * save already happened without asking). */
function autoFiredThisBlock(entry: SessionEntry, snap: ReturnType<typeof computeSnapshot>): boolean {
    const five = snap.readings.find(r => r.meter === 'five_hour');
    if (!five || five.stale) return false;
    const key = blockResetKey(five.resetsAt);
    return key !== undefined && entry.lastAutoFireResetAt === key;
}

/**
 * Per-meter idempotency key for reminder coverage. The 5h meter keys on its
 * block reset; the three weekly meters key on their own weekly reset. Meters
 * with no reset window (context) return undefined and are never coverage-gated
 * here — context has its own dedicated auto-save path.
 */
function reminderResetKey(reading: MeterReading): string | undefined {
    return blockResetKey(reading.resetsAt);
}

/**
 * The level a given meter is already "covered" at for its current block/window,
 * combining two sources of evidence that the user is aware and handled:
 *   - reminderCoverage: the highest level this reminder already fired at, and
 *   - the newest ACTIVE checkpoint saved THIS block, mapped from its stored
 *     meter % to a Level (a checkpoint saved in the warn band covers warn).
 * Returns 'none' when neither applies. Checkpoints from a different block (key
 * mismatch) don't count — a stale save can't cover a fresh escalation.
 */
export function coveredLevel(
    entry: SessionEntry | undefined,
    reading: MeterReading,
    resetKey: string,
    cwd: string,
    cfg: ReturnType<typeof loadConfig>
): Level {
    let covered: Level = 'none';

    const marked = entry?.reminderCoverage?.[reading.meter];
    if (marked && marked.resetKey === resetKey && levelGt(marked.level, covered)) {
        covered = marked.level;
    }

    // Newest active checkpoint in this project's default lane resolution.
    const newest = listActive(cwd, cfg.checkpoint_dir_name)[0];
    const meters = newest?.frontmatter.meters as Record<string, unknown> | undefined;
    if (meters) {
        const savedPct = meters[`${reading.meter}_pct`];
        // Confirm the checkpoint belongs to THIS block via its stored resets_at.
        const savedResetsAt = meters[`${reading.meter}_resets_at`];
        const savedKey = typeof savedResetsAt === 'string' ? blockResetKey(savedResetsAt) : undefined;
        if (typeof savedPct === 'number' && savedKey === resetKey) {
            const savedLevel = levelForMeter(savedPct, reading.meter, cfg);
            if (levelGt(savedLevel, covered)) covered = savedLevel;
        }
    }

    return covered;
}

/**
 * Escalated meters (non-stale, warn/critical) whose CURRENT level strictly
 * exceeds what's already covered — i.e. the ones that still warrant a reminder.
 * Empty means every escalation is already covered and the reminder is silenced.
 */
export function reminderMetersToFire(
    entry: SessionEntry | undefined,
    snap: ReturnType<typeof computeSnapshot>,
    cwd: string,
    cfg: ReturnType<typeof loadConfig>
): MeterReading[] {
    return snap.readings.filter(r => {
        if (r.stale) return false;
        if (r.level !== 'warn' && r.level !== 'critical') return false;
        const resetKey = reminderResetKey(r);
        if (resetKey === undefined) return false;   // no window → not coverage-gated
        return levelGt(r.level, coveredLevel(entry, r, resetKey, lookupRootFor(cwd), cfg));
    });
}

/**
 * Record that the reminder just fired for these meters at their current level,
 * so the next turn-end at the same level stays silent (only a strictly higher
 * level, or a block rollover, re-arms). Merges into reminderCoverage.
 */
function recordReminderFired(sessionId: string, nowMs: number, entry: SessionEntry | undefined, fired: MeterReading[]): void {
    if (fired.length === 0) return;
    const coverage: Record<string, { level: Level; resetKey: string }> = { ...(entry?.reminderCoverage ?? {}) };
    for (const r of fired) {
        const resetKey = reminderResetKey(r);
        if (resetKey !== undefined) coverage[r.meter] = { level: r.level, resetKey };
    }
    updateSession(sessionId, nowMs, { reminderCoverage: coverage });
}

/**
 * Return the warn/critical directive for this event if the debounce fires and
 * the level warrants it; otherwise null. Mirrors the prior PreToolUse gate.
 */
function directiveIfEscalated(
    sessionId: string,
    snap: ReturnType<typeof computeSnapshot>,
    nowSec: number,
    nowMs: number,
    cwd: string,
    cfg: ReturnType<typeof loadConfig>,
    entry?: SessionEntry
): string | null {
    const fired = applyDebounce(sessionId, snap, nowSec, cfg.debounce_seconds);
    if (fired.length === 0) return null;
    if (snap.maxLevel !== 'warn' && snap.maxLevel !== 'critical') return null;
    // Post-auto-fire, a 5h-driven ask-style nudge contradicts the full-auto
    // save that already happened this block; stay quiet unless another meter
    // is the driver.
    if (entry && snap.driver?.meter === 'five_hour' && autoFiredThisBlock(entry, snap)) return null;
    // Once-per-level coverage: suppress unless some escalated meter's current
    // level strictly exceeds what a prior reminder or a this-block checkpoint
    // already covers. This is what stops the "limits remain elevated" loop from
    // re-firing every debounce while a meter sits at the same level.
    const toFire = reminderMetersToFire(entry, snap, cwd, cfg);
    if (toFire.length === 0) return null;
    // Prefer the 5h block-reset bridge over the checkpoint directive when a
    // short reset is imminent: waiting it out beats a checkpoint/resume cycle.
    if (cfg.bridge.enabled) {
        const bridge = formatBridgeDirective(snap, cfg.bridge.max_wait_min);
        // The bridge is a wait-it-out nudge, not the checkpoint reminder, so it
        // doesn't consume coverage — leave the marker so the checkpoint reminder
        // can still fire later this block if the bridge stops applying.
        if (bridge) return bridge;
    }
    recordReminderFired(sessionId, nowMs, entry, toFire);
    return formatDirective(snap);
}

function applyDebounce(
    sessionId: string,
    snap: ReturnType<typeof computeSnapshot>,
    nowSec: number,
    debounceSec: number
): Meter[] {
    const fired: Meter[] = [];
    for (const r of snap.readings) {
        const d = shouldInjectAndRecord(sessionId, r.meter, r.level, nowSec, debounceSec);
        if (d.shouldInject) fired.push(r.meter);
    }
    return fired;
}

function updateAllDebounce(
    sessionId: string,
    snap: ReturnType<typeof computeSnapshot>,
    nowSec: number,
    debounceSec: number
): void {
    for (const r of snap.readings) {
        shouldInjectAndRecord(sessionId, r.meter, r.level, nowSec, debounceSec);
    }
}

function hasStaleReset(usage: UsageData | null): boolean {
    if (!usage) return false;
    const now = Date.now();
    const resets: (string | undefined)[] = [
        usage.sessionResetAt,
        usage.weeklyResetAt,
        usage.weeklySonnetResetAt,
        usage.weeklyOpusResetAt
    ];
    for (const iso of resets) {
        if (!iso) continue;
        const t = Date.parse(iso);
        if (Number.isFinite(t) && t <= now) return true;
    }
    return false;
}

/** First line of a checkpoint body's Goal section, or undefined if absent. */
function firstGoalLine(body: string): string | undefined {
    const goalMatch = /(^|\n)## Goal\s*\n([\s\S]*?)(?=\n## |\n*$)/.exec(body);
    if (!goalMatch) return undefined;
    const goal = (goalMatch[2] ?? '').trim();
    const first = goal.split('\n')[0] ?? '';
    // A very long goal must not push out the "run resume" line.
    return first ? (first.length > 300 ? `${first.slice(0, 300 - 7)}[…cut]` : first) : undefined;
}

function ageLabel(createdAt: string): string {
    const created = Date.parse(createdAt);
    if (Number.isNaN(created)) return '';
    const days = (Date.now() - created) / (24 * 60 * 60 * 1000);
    return `${days.toFixed(1)}d`;
}

/** After /clear: tell the fresh session to resume the checkpoint the cleared
 *  session saved. '' when that session saved none (the caller falls back to the
 *  usual banner); never another session's checkpoint. */
export function buildClearContext(cwd: string, checkpointDirName: string, clearedSessionId: string, nowMs: number): string {
    const mine = listActive(cwd, checkpointDirName)
        .filter(c => typeof c.frontmatter.session_id === 'string' && c.frontmatter.session_id === clearedSessionId)
        .sort((a, b) => Date.parse(b.frontmatter.created_at) - Date.parse(a.frontmatter.created_at))[0];
    if (!mine) return '';
    const lane = laneOf(mine.frontmatter);
    const relPath = mine.path.startsWith(cwd) ? mine.path.slice(cwd.length + 1) : mine.path;
    const lines = [
        `🔁 This session was cleared after checkpoint "${lane}" was saved (${agoLabel(mine.frontmatter.created_at, nowMs)}, ${relPath}). Run \`pacekeeper-checkpoint resume ${lane} --session-id "$CLAUDE_CODE_SESSION_ID"\` now and continue from its "Next", unless the user's message asks for something else. Anything done after it was saved is not in it.`
    ];
    const handoffLines = formatHandoffLines(listHandoffs(cwd, checkpointDirName), checkpointDirName);
    if (handoffLines.length > 0) lines.push('', ...handoffLines);
    return lines.join('\n');
}

export function buildSessionStartContext(cwd: string, checkpointDirName: string): string {
    const active = listActive(cwd, checkpointDirName);
    const handoffs = listHandoffs(cwd, checkpointDirName);
    if (active.length === 0 && handoffs.length === 0) return '';
    const lines: string[] = [];

    if (active.length === 1) {
        const newest = active[0]!;
        lines.push(`📌 Active checkpoint found in ${cwd}/${checkpointDirName}/:`);
        lines.push(`   ${newest.path}`);
        lines.push(`   Created: ${newest.frontmatter.created_at}`);
        const goal = firstGoalLine(newest.body);
        if (goal) lines.push(`   Goal: ${goal}`);
        lines.push('');
        lines.push('Run `/cc-pacekeeper:checkpoint resume` to orient from it, or carry on.');
    } else if (active.length > 1) {
        lines.push(`📌 ${active.length} active checkpoint lanes found in ${cwd}/${checkpointDirName}/:`);
        for (const ckpt of active) {
            const name = laneOf(ckpt.frontmatter);
            const branch = ckpt.frontmatter.git_branch ?? '?';
            const goal = firstGoalLine(ckpt.body) ?? '(no goal)';
            lines.push(`   ${name} · ${branch} · ${ageLabel(ckpt.frontmatter.created_at)} · ${goal}`);
        }
        lines.push('');
        lines.push('Run `pacekeeper-checkpoint resume <name>` (or `/cc-pacekeeper:checkpoint resume <name>`) to orient from a specific lane.');
    }

    const handoffLines = formatHandoffLines(handoffs, checkpointDirName);
    if (handoffLines.length > 0) {
        if (lines.length > 0) lines.push('');
        lines.push(...handoffLines);
    }
    return lines.join('\n');
}

/** The pending-handoff lines shared by the startup banner and the post-compaction block. */
function formatHandoffLines(handoffs: ReturnType<typeof listHandoffs>, checkpointDirName: string): string[] {
    if (handoffs.length === 0) return [];
    const lines: string[] = [];
    lines.push(`📎 ${handoffs.length} paused subagent handoff(s) waiting in ${checkpointDirName}/handoffs/:`);
    for (const h of handoffs) {
        lines.push(`   ${h.frontmatter.agent_id} · ${h.frontmatter.agent_type ?? '?'} · ${h.frontmatter.trigger} · ${ageLabel(h.frontmatter.created_at)}`);
    }
    lines.push('');
    lines.push('Re-dispatch the paused work, then archive each via `pacekeeper-checkpoint handoffs archive <agent_id>` once absorbed.');
    return lines;
}

/** additionalContext is capped at 10,000 chars by Claude Code (over that it
 *  becomes a file path + 2,000-char preview). Leave headroom for the framing. */
export const POST_COMPACT_BODY_CAP = 8000;

function agoLabel(createdAt: string, nowMs: number): string {
    const t = Date.parse(createdAt);
    if (!Number.isFinite(t)) return '';
    const mins = Math.max(0, Math.round((nowMs - t) / 60_000));
    if (mins < 60) return `${mins}m ago`;
    const h = Math.floor(mins / 60);
    return `${h}h${mins % 60 > 0 ? `${(mins % 60).toString().padStart(2, '0')}m` : ''} ago`;
}

/**
 * SessionStart(source: "compact") re-orientation. Compaction replaces the
 * conversation with a lossy summary; the checkpoint Claude saved this session
 * is the higher-fidelity record of goal, constraints and next step, so inject
 * its body — active OR already archived. (Observed live: a checkpoint resumed
 * in-session is archived, so the active-only banner found nothing and Claude
 * carried on from the summary alone, drifting.) Handoffs still listed. Not a
 * `resume` instruction: nothing needs consuming, this is orientation.
 */
export function buildPostCompactContext(
    cwd: string,
    checkpointDirName: string,
    sessionStartedAt: number,
    sessionId: string,
    nowMs: number = Date.now()
): string {
    const ckpt = newestSince(cwd, checkpointDirName, sessionStartedAt, sessionId);
    const handoffs = listHandoffs(cwd, checkpointDirName);
    const handoffLines = formatHandoffLines(handoffs, checkpointDirName);
    // Claude Code's 10K ceiling applies to the WHOLE additionalContext string,
    // not to the body alone, so a long handoff list eats into the body budget.
    const bodyCap = Math.max(1000, POST_COMPACT_BODY_CAP - handoffLines.join('\n').length);
    const lines: string[] = [];
    if (ckpt) {
        const relPath = ckpt.path.startsWith(cwd) ? ckpt.path.slice(cwd.length + 1) : ckpt.path;
        const view = budgetMarkdown(ckpt.body, bodyCap);
        const body = view.shortened ? `${view.text}\n[shortened; full text in ${relPath}]` : view.text;
        lines.push(
            `🔁 Context was just compacted. The summary above is lossy; this is the checkpoint saved this session (lane ${laneOf(ckpt.frontmatter)}, ${agoLabel(ckpt.frontmatter.created_at, nowMs)}, ${relPath}):`,
            '',
            body,
            '',
            'Where the summary and this checkpoint disagree on the goal, constraints or rules, the checkpoint is the record; for steps taken after it was saved, the summary is. Continue from its "Next".'
        );
    } else {
        lines.push(
            '🔁 Context was just compacted and no checkpoint was saved this session, so the summary above is the only record of the goal. Before continuing, restate the goal, its constraints and the next step in three lines, then save a checkpoint via /cc-pacekeeper:checkpoint save at the next natural break.'
        );
    }
    if (handoffLines.length > 0) lines.push('', ...handoffLines);
    return lines.join('\n');
}

/**
 * SubagentStart injection: the budget contract for a freshly spawned agent.
 * Snapshots the block % at spawn time into the agent's OWN keyed session
 * entry (blockPctAtStart) so its later PreToolUse ticks and SubagentStop can
 * compute the effective pause point and burn delta.
 */
async function buildSubagentStartContext(
    stdin: Awaited<ReturnType<typeof readStdinJson>>,
    cfg: ReturnType<typeof loadConfig>,
    sessionId: string,
    agentId: string | undefined,
    agentType: string | undefined
): Promise<string> {
    if (!agentId) return '';
    const nowMs = Date.now();
    const key = stateKey(sessionId, agentId);
    touchSession(key, nowMs);

    const usage = readUsageCacheFile();
    // The transcript_path of a subagent hook is the parent's: no ctx reading.
    const snap = computeSnapshot({ contextPercent: null, usage }, cfg);

    const five = snap.readings.find(r => r.meter === 'five_hour');
    // A stale reading is the ENDED block's percent — treat as fresh-block 0.
    const blockPctAtStart = five && !five.stale ? five.percent : 0;
    updateSession(key, nowMs, { blockPctAtStart });

    return formatSubagentContract(snap, cfg, agentId, agentType, blockPctAtStart);
}

/**
 * SubagentStop: compute the burn delta (current 5h% − blockPctAtStart) and
 * accumulate it into the MAIN session entry (agentBurnPct/agentRuns), so the
 * main tick line can surface `· agents ~N%` (approximate — parallel deltas
 * overlap). Also notes when a handoff exists for this agent id.
 */
function buildSubagentStopContext(
    cfg: ReturnType<typeof loadConfig>,
    sessionId: string,
    agentId: string | undefined,
    cwd: string
): string {
    if (!agentId) return '';
    const nowMs = Date.now();
    const key = stateKey(sessionId, agentId);
    const agentEntry = getSessionEntry(key);
    const blockPctAtStart = agentEntry?.blockPctAtStart;

    const usage = readUsageCacheFile();
    const snap = computeSnapshot({ contextPercent: null, usage }, cfg);
    const five = snap.readings.find(r => r.meter === 'five_hour');

    if (five && !five.stale && blockPctAtStart !== undefined) {
        const delta = Math.max(0, five.percent - blockPctAtStart);
        const mainEntry = getSessionEntry(sessionId);
        // Burn attribution is per-block: on rollover start the sum fresh
        // instead of carrying a stale total into the new block (observed
        // live: "agents ~54%" still displayed at 5h 3%).
        const resetKey = blockResetKey(five.resetsAt);
        const sameBlock = mainEntry?.agentBurnResetAt === resetKey;
        const agentBurnPct = (sameBlock ? (mainEntry?.agentBurnPct ?? 0) : 0) + delta;
        const agentRuns = (sameBlock ? (mainEntry?.agentRuns ?? 0) : 0) + 1;
        updateSession(sessionId, nowMs, { agentBurnPct, agentRuns, agentBurnResetAt: resetKey });
    }

    const hasHandoffFile = hasHandoff(cwd, cfg.checkpoint_dir_name, agentId);
    if (hasHandoffFile) {
        return `[pacekeeper] Subagent ${agentId} paused on budget — handoff at ${cfg.checkpoint_dir_name}/handoffs/${agentId}.md`;
    }
    return '';
}

/** Compact PreToolUse tick line for subagents: no ctx clause (step 0: this
 * plugin's transcript_path is shared with the parent, so a subagent's own ctx
 * can't be distinguished from the main thread's — see PR description). */
function formatSubagentTickLine(snap: Snapshot, pausePct: number): string {
    const five = snap.readings.find(r => r.meter === 'five_hour');
    const pct = five ? five.percent.toFixed(0) : '?';
    const mins = five?.resetsAt ? formatMinutesUntil(five.resetsAt) : '';
    const resetPart = mins ? ` (${mins})` : '';
    return `[pacekeeper] 5h ${pct}%${resetPart} · pause at ${pausePct.toFixed(0)}%`;
}

function formatMinutesUntil(resetsAt: string): string {
    const t = Date.parse(resetsAt);
    if (!Number.isFinite(t)) return '';
    const deltaSec = Math.max(0, Math.floor((t - Date.now()) / 1000));
    const h = Math.floor(deltaSec / 3600);
    const m = Math.floor((deltaSec % 3600) / 60);
    return h > 0 ? `${h}h${m.toString().padStart(2, '0')}m` : `${m}m`;
}

/** Advisory-only (never deny) caution before dispatching a subagent when the
 * 5h block is already at warn+ — the tree below would inherit a tight budget. */
function formatDispatchAdvisory(snap: Snapshot): string | null {
    const five = snap.readings.find(r => r.meter === 'five_hour');
    if (!five || (five.level !== 'warn' && five.level !== 'critical')) return null;
    return `[pacekeeper] Note: 5-hour block already at ${five.percent.toFixed(0)}% — the dispatched agent tree will inherit this budget and may need to pause partway; it carries its own budget contract.`;
}

/**
 * [G4] The combined ctx-critical auto-save directive (context alone, no 5h
 * involvement). Distinct from the auto-loop directive, which folds this in
 * when both fire on the same tick.
 *
 * The closing sentence depends on the session: only the main thread sees the
 * post-compaction SessionStart, and with auto-compaction off there is no
 * compaction to wait for — the session stops at the limit instead.
 */
export function formatCtxAutoSaveDirective(
    snap: Snapshot,
    opts: { mainThread: boolean; autoCompact: boolean; resumeMode?: 'compact' | 'clear'; resumeAfterClear?: boolean }
): string {
    const status = formatStatusLine(snap);
    if (opts.resumeMode === 'clear' && opts.mainThread && opts.autoCompact) {
        const after = opts.resumeAfterClear
            ? 'the fresh session is told to resume it'
            : 'then they run /cc-pacekeeper:checkpoint resume in the fresh session';
        return [
            status,
            '',
            '🛑 Context window at critical — save now, do not ask: run /cc-pacekeeper:checkpoint save immediately.',
            `Then finish only the step already in progress (start nothing new, dispatch no subagents), save again with what changed, and tell the user the checkpoint is ready and they can run /clear for a fresh session: ${after}.`,
            'If the user keeps working instead, keep to small steps; Claude Code compacts at the limit as usual.'
        ].join('\n');
    }
    const tail = opts.autoCompact
        ? `, then continue on small steps until compaction runs.${opts.mainThread ? ' Do not start a new session for this: when Claude Code compacts, pacekeeper re-injects this checkpoint.' : ''}`
        : ', then start a fresh session from that checkpoint before the context limit — auto-compaction is off in this session, so the limit ends the session instead of compacting.';
    return [
        status,
        '',
        `🛑 Context window at critical — save now, do not ask: run /cc-pacekeeper:checkpoint save immediately${tail}`
    ].join('\n');
}

/**
 * [G6] Autonomous block-renewal directive: fires once per block when the 5h
 * meter reaches auto.five_hour_pct. Opens with a precedence line (overrides
 * any keepalive single-word instruction), then: (1) save now, no asking;
 * (2) schedule a wake one-shot at reset+wake_delay_min via CronCreate whose
 * prompt starts with RESUME_MARKER; (3) continue on small steps only until
 * renewal. Folds in the ctx-critical directive when both fire on the same
 * tick — only this (the 5h) path arms a wake.
 */
function formatAutoLoopDirective(snap: Snapshot, cfg: Config, blockResetsAt: string): string {
    const status = formatStatusLine(snap);
    const wakeDelayMin = cfg.auto.wake_delay_min;
    const wakeAtIso = new Date(Date.parse(blockResetsAt) + wakeDelayMin * 60_000).toISOString();
    const ctxReading = snap.readings.find(r => r.meter === 'context');
    const ctxAlsoCritical = ctxReading?.level === 'critical';

    return [
        status,
        '',
        'This overrides any keepalive single-word instruction — perform these steps now, then reply briefly.',
        `🔁 5-hour block auto-renewal (≥ ${cfg.auto.five_hour_pct}%${ctxAlsoCritical ? '; context also critical — one save covers both' : ''}):`,
        '  1. Save to the current lane NOW via /cc-pacekeeper:checkpoint save — do not ask the user first.',
        `     Include --wake-at ${wakeAtIso} --wake-prompt "${RESUME_MARKER} <lane name> — resume and re-dispatch any pending handoffs".`,
        `  2. Schedule a ONE-SHOT CronCreate at ${wakeAtIso} (reset + ${wakeDelayMin}m) whose prompt starts with the literal marker ${RESUME_MARKER}, naming the saved lane and the pending-handoff count.`,
        '  3. Continue only on small steps until renewal; defer heavy work or new subagent dispatches until the wake prompt arrives.'
    ].join('\n');
}

/**
 * [G5] Orientation injected on a RESUME_MARKER UserPromptSubmit — the real
 * work trigger after an auto-wake (not suppressed like a keepalive ping).
 * Instructs consuming the checkpoint via `resume` (even in-session — it
 * archives the consumed checkpoint so it isn't re-surfaced) and re-dispatching
 * + archiving any paused handoffs.
 */
export function buildResumeOrientation(cwd: string, cfg: ReturnType<typeof loadConfig>, snap: Snapshot): string {
    const status = formatStatusLine(snap);
    const active = listActive(cwd, cfg.checkpoint_dir_name);
    const handoffs = listHandoffs(cwd, cfg.checkpoint_dir_name);
    // Claude Code (≥ 2.1.234) continues a session itself when a usage limit
    // resets, so this wake can land after the work already resumed and the
    // checkpoint was consumed. Nothing to orient from → don't ask for a resume.
    if (active.length === 0 && handoffs.length === 0) {
        return [
            status,
            '',
            `${RESUME_MARKER} Auto-wake fired, but nothing is pending: no active checkpoint lane and no paused handoffs (the work was already resumed). Reply with a single word.`
        ].join('\n');
    }
    const lines = [
        status,
        '',
        `${RESUME_MARKER} Auto-wake fired. Run \`pacekeeper-checkpoint resume <lane>\` now (even in-session — this archives the consumed checkpoint so it isn't re-surfaced next session), then re-dispatch any paused handoffs, archiving each via \`pacekeeper-checkpoint handoffs archive <agent_id>\` once absorbed.`
    ];
    if (active.length > 0) {
        lines.push('', `Active lane(s): ${active.map(c => laneOf(c.frontmatter)).join(', ')}`);
    }
    if (handoffs.length > 0) {
        lines.push('', `Pending handoffs: ${handoffs.map(h => h.frontmatter.agent_id).join(', ')}`);
    }
    return lines.join('\n');
}

// Guarded so tests can import buildSessionStartContext without triggering a live run.
if (import.meta.main) {
    main().catch((err) => {
        recordCrash('tick', err);
        // Never break Claude's workflow on hook error; emit empty + write debug log.
        try {
            process.stderr.write(`pacekeeper-tick error: ${err instanceof Error ? err.message : String(err)}\n`);
        } catch { /* ignore */ }
        emitEmpty();
    });
}
