import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { DEFAULT_CONTEXT_WINDOW_SIZE, getContextConfig } from './vendor/model-context';
import { getClaudeConfigDir } from './vendor/claude-config-dir';
import { readSettingFromScopes, settingsFiles } from './cache-ttl';
import { readCachedMaxInputTokens } from './model-info';

/**
 * Compute the current context window token count from a Claude Code transcript JSONL.
 *
 * Strategy: walk the file backwards looking for the most recent assistant turn that
 * carries a `message.usage` object. That `usage` is cumulative for the conversation
 * up to that point (it reflects what was sent to the model on that turn), so it is
 * the right number for "how full is the context right now." A compact_boundary
 * entry met before any assistant usage short-circuits to its postTokens (see
 * CompactBoundarySchema).
 *
 * Returns null if the transcript can't be read or has no usable usage record yet.
 */

const UsageSchema = z.object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    cache_creation_input_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional()
});

const AssistantMessageSchema = z.object({
    type: z.literal('assistant').optional(),
    isSidechain: z.boolean().optional(),
    message: z.object({
        model: z.string().optional(),
        usage: UsageSchema.optional()
    }).optional()
});

/**
 * Claude Code writes this system entry when it compacts. Every usage record
 * above it describes the discarded conversation, so once we meet it walking
 * backwards the honest answer is the post-compaction size it carries.
 * `postTokens` is the summary + preserved tail; the fixed prefix (system
 * prompt, tools) is added back by the first real assistant turn's usage.
 */
const CompactBoundarySchema = z.object({
    type: z.literal('system'),
    subtype: z.literal('compact_boundary'),
    isSidechain: z.boolean().optional(),
    compactMetadata: z.object({ postTokens: z.number().optional() }).optional()
});

/** On resume Claude Code writes an assistant row with this model, "No response
 *  requested." and all-zero usage. It is not a reading and not a model. */
const SYNTHETIC_MODEL = '<synthetic>';

export interface ContextTokens {
    inputTotal: number;
    outputTotal: number;
    cached: number;
    /** input + cache_creation + cache_read — the number that fills the window. */
    contextLength: number;
    /** Model id from the same assistant turn, if present. */
    model?: string;
    /** Set when the reading came from a compact_boundary entry, not a turn. */
    fromCompactBoundary?: true;
}

export function readContextTokens(transcriptPath: string): ContextTokens | null {
    let raw: string;
    try {
        raw = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
        return null;
    }
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || line.length === 0) continue;
        let obj: unknown;
        try { obj = JSON.parse(line); } catch { continue; }
        const boundary = CompactBoundarySchema.safeParse(obj);
        if (boundary.success) {
            if (boundary.data.isSidechain === true) continue;
            const post = boundary.data.compactMetadata?.postTokens;
            if (post === undefined) return null;
            return { inputTotal: post, outputTotal: 0, cached: 0, contextLength: post, fromCompactBoundary: true };
        }
        const parsed = AssistantMessageSchema.safeParse(obj);
        if (!parsed.success) continue;
        if (parsed.data.isSidechain === true) continue;
        if (parsed.data.message?.model === SYNTHETIC_MODEL) continue;
        const usage = parsed.data.message?.usage;
        if (!usage) continue;
        const input = usage.input_tokens ?? 0;
        const output = usage.output_tokens ?? 0;
        const creation = usage.cache_creation_input_tokens ?? 0;
        const read = usage.cache_read_input_tokens ?? 0;
        return {
            inputTotal: input,
            outputTotal: output,
            cached: creation + read,
            contextLength: input + creation + read,
            model: parsed.data.message?.model
        };
    }
    return null;
}

/**
 * Read the most recent assistant turn's model id from a transcript without
 * requiring a usage record. Useful at SessionStart-ish moments when no
 * assistant turn has emitted usage yet but the transcript already exists.
 * Returns null if the transcript can't be read or no model is found.
 */
export function readMostRecentModel(transcriptPath: string): string | null {
    let raw: string;
    try {
        raw = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
        return null;
    }
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || line.length === 0) continue;
        let obj: unknown;
        try { obj = JSON.parse(line); } catch { continue; }
        const parsed = AssistantMessageSchema.safeParse(obj);
        if (!parsed.success) continue;
        if (parsed.data.isSidechain === true) continue;
        const model = parsed.data.message?.model;
        if (model && model !== SYNTHETIC_MODEL) return model;
    }
    return null;
}

/** Where Claude Code compacts a 1M-window session whose auto-compact window is
 *  the full 1M ("compaction runs at about 967K tokens" after `/autocompact 1M`
 *  — docs, model-config § Compaction near 400K on a 1M model). Also the point
 *  for 1M models that are NOT native 1M (Opus 4.6 / Sonnet 4.6 `[1m]`), which
 *  compact at the context limit by default. */
export const ONE_M_AUTOCOMPACT_TOKENS = 967_000;

/** `auto` on a current native-1M model is a 400K window (Claude Code 2.1.334+,
 *  docs, model-config § Compaction near 400K on a 1M model): "On auto at 400K,
 *  compaction runs at about 367K tokens." */
export const AUTO_400K_WINDOW_TOKENS = 400_000;
export const AUTO_400K_COMPACT_TOKENS = 367_000;

/** Compaction runs this far below the auto-compact window. The documented
 *  points agree: 400K -> ~367K and 1M -> ~967K (docs, model-config
 *  § Compaction near 400K on a 1M model). Live runs on 2.1.352 agree for
 *  explicit windows of 100K (66.7K to 68.3K) and 200K (164.9K to 168.9K), so
 *  the same reserve is used for every window set explicitly. */
export const AUTOCOMPACT_RESERVE_TOKENS = 33_000;

/** The part of the window CLAUDE_AUTOCOMPACT_PCT_OVERRIDE does not count: the
 *  percentage is of the window minus this. INFERRED from live runs on Claude
 *  Code 2.1.352, not documented: window 200K at 50% compacted at 88.3K to
 *  90.0K, 100K at 60% at 47.1K to 48.8K, a native-1M default at 10% at 97.5K
 *  to 99.7K. */
const PCT_OVERRIDE_BASE_OFFSET_TOKENS = 20_000;

/** Where compaction runs for a window: the reserve below it, or earlier when
 *  CLAUDE_AUTOCOMPACT_PCT_OVERRIDE asks ("lower values compact earlier in
 *  that window, and higher ones stop at its default threshold"; env-vars).
 *  With no reserve the session compacts at the model's full limit, which the
 *  override does not move ("applies only in sessions that compact before the
 *  model's context limit"; claude-haiku-4-5 on defaults passed 122K at 50%). */
function compactionPoint(window: number, pct: number | null, reserve = AUTOCOMPACT_RESERVE_TOKENS): number {
    const point = window - reserve;
    if (pct === null || reserve === 0) return point;
    return Math.min(point, Math.round((window - PCT_OVERRIDE_BASE_OFFSET_TOKENS) * pct / 100));
}

/**
 * Whether a default window under 1M compacts early (at the reserve below it)
 * rather than at the model's full limit. model-config § Default auto-compact
 * thresholds: Sonnet 4.6 and Opus 4.6 without extended context, and native-1M
 * models held at 200K (CLAUDE_CODE_DISABLE_1M_CONTEXT=1) "compact at the 200K
 * boundary" (seen live: sonnet-4-6 165.7K to 169.6K, haiku-5-5 with
 * DISABLE_1M 165.2K to 167.4K; haiku-4-5, outside the list, 198K to 202K). A
 * native-1M model a hook reports at 200K for another reason (no 1M
 * entitlement) is ASSUMED to behave like the DISABLE_1M case.
 */
function compactsEarlyBelow1M(model: string | undefined): boolean {
    return isNative1MModel(model) || (!!model && /^claude-(sonnet|opus)-4-6$/.test(canonicalModelId(model)));
}

/** CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: a percentage from 1 to 100, else null. */
export function parsePctOverride(raw: unknown): number | null {
    if (typeof raw !== 'string' || !/^\s*\d+(?:\.\d+)?\s*$/.test(raw)) return null;
    const n = Number.parseFloat(raw);
    return n >= 1 && n <= 100 ? n : null;
}

/** A session seen above this many tokens without compacting is not on a 400K
 *  window, whatever the defaults say (docs list cases that run past 400K on
 *  auto: a resumed conversation already past 400K, scheduled tasks, versions
 *  before 2.1.334, a raised window for large system prompts, a size saved only
 *  to a claude.ai account). */
export const AUTO_400K_RAISED_ABOVE_TOKENS = AUTO_400K_WINDOW_TOKENS;

/** The range the auto-compact window is clamped to: the docs say it is "at
 *  least 100000" (settings-reference, model-config); the upper bound is ours,
 *  the largest window there is. */
const AUTO_COMPACT_MIN_TOKENS = 100_000;
const AUTO_COMPACT_MAX_TOKENS = 1_000_000;

export function clampAutoCompact(tokens: number): number {
    return Math.min(AUTO_COMPACT_MAX_TOKENS, Math.max(AUTO_COMPACT_MIN_TOKENS, tokens));
}

/**
 * Parse CLAUDE_CODE_AUTO_COMPACT_WINDOW (docs, model-config § Values and
 * warnings): a plain number is that many tokens (`200` means 200 tokens, then
 * the 100K minimum), and since Claude Code 2.1.304 a `k` or `M` suffix means
 * thousands or millions (`500k`, `1M`). Anything else "isn't a usable size"
 * and is ignored, so the next source applies; `0` is treated the same way
 * (the docs do not say). Deliberately not parseWindowSetting, whose bare
 * 100..1000 means thousands: the env var does not.
 */
export function parseWindowEnv(raw: unknown): number | null {
    if (typeof raw !== 'string') return null;
    const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM])?\s*$/.exec(raw);
    if (!m) return null;
    const n = Number.parseFloat(m[1]!);
    if (!Number.isFinite(n) || n <= 0) return null;
    const unit = m[2]?.toLowerCase();
    if (unit === 'm') return Math.round(n * 1_000_000);
    if (unit === 'k') return Math.round(n * 1_000);
    return Math.round(n);
}

/**
 * Parse a window size in the forms the `autoCompactWindow` setting and the
 * `/autocompact` command accept (NOT the env var — see parseWindowEnv): a
 * plain token count, `500k` / `1M`, or a bare 100..1000 meaning thousands.
 * Null otherwise.
 */
export function parseWindowSetting(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
    if (typeof raw !== 'string') return null;
    const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM])?\s*$/.exec(raw);
    if (!m) return null;
    const n = Number.parseFloat(m[1]!);
    if (!Number.isFinite(n) || n <= 0) return null;
    const unit = m[2]?.toLowerCase();
    if (unit === 'm') return Math.round(n * 1_000_000);
    if (unit === 'k') return Math.round(n * 1_000);
    return n >= 100 && n <= 1000 ? Math.round(n * 1_000) : Math.round(n);
}

/**
 * Canonical form of a model id for `modelSettings` lookups. Claude Code
 * "writes each entry under the model's canonical name, such as
 * `claude-opus-5-5`, and matches that model's alias, date-suffixed, `[1m]`,
 * and recognized provider-specific IDs to the same entry" (docs,
 * settings-reference § modelSettings). Aliases (`opus`) cannot be resolved
 * here; transcripts and hooks carry full ids.
 */
export function canonicalModelId(model: string): string {
    let id = model.trim().toLowerCase();
    id = id.replace(/\s*\[[^\]]*\]\s*$/, '');                 // [1m]
    const at = id.indexOf('claude-');
    if (at > 0) id = id.slice(at);                              // us.anthropic.claude-…, provider prefixes
    id = id.replace(/@.*$/, '');                                 // vertex: claude-…@20251101
    id = id.replace(/-v\d+(?::\d+)?$/, '');                     // bedrock: …-v1:0
    id = id.replace(/-\d{8}$/, '');                              // date suffix
    return id;
}

export interface ScopeWindowSettings {
    file: string;
    /** `modelSettings[<id>].autoCompactWindow`, keyed by canonical model id. */
    perModel: Map<string, number | 'auto'>;
    /** The top-level `autoCompactWindow`, or null. */
    topLevel: number | null;
}

/**
 * The auto-compact window settings in each Claude Code settings file that
 * sets one, highest precedence first (project local, project, user; see
 * settingsFiles). Managed and server-managed settings, `--settings` files and
 * the `--autocompact` flag are not visible to a hook.
 */
export function windowSettingsByScope(projectDir: string = process.env.CLAUDE_PROJECT_DIR ?? process.cwd()): ScopeWindowSettings[] {
    const out: ScopeWindowSettings[] = [];
    for (const file of settingsFiles(getClaudeConfigDir(), projectDir)) {
        let parsed: unknown;
        try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const settings = parsed as Record<string, unknown>;
        const perModel = new Map<string, number | 'auto'>();
        const ms = settings.modelSettings;
        if (ms && typeof ms === 'object' && !Array.isArray(ms)) {
            for (const [key, entry] of Object.entries(ms as Record<string, unknown>)) {
                const v = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).autoCompactWindow : undefined;
                const w = typeof v === 'string' && v.trim().toLowerCase() === 'auto' ? 'auto' : parseWindowSetting(v);
                if (w !== null) perModel.set(canonicalModelId(key), w);
            }
        }
        const topLevel = parseWindowSetting(settings.autoCompactWindow);
        if (perModel.size > 0 || topLevel !== null) out.push({ file, perModel, topLevel });
    }
    return out;
}

/**
 * The window the settings files give `model`: a token count, or `'auto'`.
 * The highest-precedence file that sets either a size for this model or a
 * top-level size decides, and within that file the model's entry wins (docs,
 * settings-reference § modelSettings and § autoCompactWindow; `/autocompact`
 * saves the per-model entry, and Keep on the one-time 400K prompt saves 1M).
 * The docs state the cross-file rule for effortLevel; it is assumed here.
 * Null when no file sets one.
 */
export function readWindowSetting(model: string | undefined, projectDir?: string): { window: number | 'auto'; file: string; perModel: boolean } | null {
    const id = model ? canonicalModelId(model) : undefined;
    for (const s of windowSettingsByScope(projectDir)) {
        const per = id !== undefined ? s.perModel.get(id) : undefined;
        if (per !== undefined) return { window: per, file: s.file, perModel: true };
        if (s.topLevel !== null) return { window: s.topLevel, file: s.file, perModel: false };
    }
    return null;
}

/**
 * Whether `auto` means the 400K window for this model: current models with a
 * native 1M window — "the Fable models, Sonnet 5 and later, Haiku 5.5, and
 * Opus 4.7 and later" (docs, model-config § Default auto-compact thresholds).
 * Anything else, including ids Claude Code would not recognize (gateway
 * aliases), keeps compacting at its window, so it answers false.
 */
export function isNative1MModel(model: string | undefined): boolean {
    if (!model) return false;
    const id = canonicalModelId(model);
    const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?(?![\d])/.exec(id);
    if (!m) return false;
    const family = m[1]!;
    const major = Number(m[2]);
    const minor = m[3] !== undefined ? Number(m[3]) : 0;
    // Old-style ids put the version first (claude-3-5-sonnet); those never match above.
    const atLeast = (a: number, b: number): boolean => major > a || (major === a && minor >= b);
    switch (family) {
        case 'fable': return true;
        case 'mythos': return true;
        case 'sonnet': return atLeast(5, 0);
        case 'haiku': return atLeast(5, 5);
        case 'opus': return atLeast(4, 7);
        default: return false;
    }
}

/** An on/off env var as the docs define it: `1`, `true`, `yes` or `on`, in any casing, is on. */
function envOn(raw: string | undefined): boolean {
    return raw !== undefined && ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

/**
 * Whether Claude Code compacts automatically at all: off via the
 * `DISABLE_AUTO_COMPACT` or `DISABLE_COMPACT` env var (env-vars; the latter
 * disables all compaction), or `autoCompactEnabled: false` in a settings file
 * (valid in any: the highest of project local, project and user that sets it
 * decides). With it off a session stops at the context limit instead of
 * compacting, so directives that promise a compaction must not be emitted.
 * Anything unreadable means "on", the default.
 */
export function readAutoCompactEnabled(projectDir: string = process.env.CLAUDE_PROJECT_DIR ?? process.cwd()): boolean {
    try {
        if (envOn(process.env.DISABLE_AUTO_COMPACT) || envOn(process.env.DISABLE_COMPACT)) return false;
        return readSettingFromScopes(getClaudeConfigDir(), projectDir, 'autoCompactEnabled', v => typeof v === 'boolean' ? v : null) !== false;
    } catch {
        return true;
    }
}

export type AutoCompactSource = 'env' | 'settings' | 'auto-400k' | 'auto-raised' | 'model-default';

export interface AutoCompactOpts {
    /** The session's model id, for `modelSettings` and the native-1M test. */
    model?: string;
    /** This session was seen past 400K without compacting: `auto` is not 400K here. */
    raised?: boolean;
    /** Auto-compaction on (default true). Off, a session runs to its limit. */
    autoCompact?: boolean;
    /** Where the project's settings files live (default: CLAUDE_PROJECT_DIR, else cwd). */
    projectDir?: string;
}

/**
 * The token count at which Claude Code compacts a conversation on a model
 * whose window is `maxTokens`. This is the ctx% denominator: the meter reads
 * 100% when compaction is due, as far as the documented and live-observed
 * points go (see AUTOCOMPACT_RESERVE_TOKENS, compactsEarlyBelow1M and
 * PCT_OVERRIDE_BASE_OFFSET_TOKENS).
 * The window, in Claude Code's order: CLAUDE_CODE_AUTO_COMPACT_WINDOW, then
 * the settings files (`settingsWindow`; undefined reads them, see
 * readWindowSetting), then `auto`. A window set explicitly is clamped to
 * [100K, 1M], capped at the model's window, and compacts
 * AUTOCOMPACT_RESERVE_TOKENS below that.
 *
 * `auto` is the model default: ~367K on a current native-1M model (400K
 * window, Claude Code 2.1.334+), unless this session has already run past
 * 400K without compacting (`raised`), or auto-compaction is off; ~967K for
 * any other 1M window, or when CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is set
 * outside a cloud session (it "makes the default window 1M"); under 1M,
 * 33K below the window for Sonnet 4.6, Opus 4.6 and native-1M models held
 * there (see compactsEarlyBelow1M), the full window for any other model.
 *
 * Historical note: until 0.10 the denominator was 0.8 × window (ccstatusline's
 * "usable" ratio). On 1M models that reported ~95% at a real 760K, ~200K short
 * of compaction — observed live driving premature checkpoint-and-restart
 * cycles that discarded the whole conversation.
 */
export function autoCompactWindow(
    maxTokens: number,
    env: NodeJS.ProcessEnv = process.env,
    settingsWindow?: number | 'auto' | null,
    opts: AutoCompactOpts = {}
): { tokens: number; source: AutoCompactSource } {
    const autoCompact = opts.autoCompact ?? true;
    const pct = autoCompact ? parsePctOverride(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) : null;
    // "On native 1M models outside cloud sessions, it makes the default window
    // 1M" (env-vars); CLAUDE_CODE_REMOTE marks a cloud session.
    const makesDefault1M = pct !== null && !envOn(env.CLAUDE_CODE_REMOTE);
    const explicit = (window: number, source: AutoCompactSource) =>
        ({ tokens: compactionPoint(Math.min(clampAutoCompact(window), maxTokens), pct), source });
    const fromEnv = parseWindowEnv(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    if (fromEnv !== null) return explicit(fromEnv, 'env');
    const fromSettings = settingsWindow !== undefined ? settingsWindow : readWindowSetting(opts.model, opts.projectDir)?.window ?? null;
    if (typeof fromSettings === 'number') return explicit(fromSettings, 'settings');
    if (maxTokens >= 1_000_000) {
        const auto400k = autoCompact && !makesDefault1M && isNative1MModel(opts.model);
        if (auto400k && !opts.raised) return { tokens: compactionPoint(AUTO_400K_WINDOW_TOKENS, pct), source: 'auto-400k' };
        return { tokens: compactionPoint(1_000_000, pct), source: auto400k ? 'auto-raised' : 'model-default' };
    }
    // Under 1M: the early-compacting models above carry the reserve (auto-compaction
    // on), every other model compacts at its full window.
    return { tokens: compactionPoint(maxTokens, pct, autoCompact && compactsEarlyBelow1M(opts.model) ? AUTOCOMPACT_RESERVE_TOKENS : 0), source: 'model-default' };
}

/**
 * The model's context window, in this order:
 *   1. Explicit non-default `configOverride` (user-set value).
 *   2. Cached `max_input_tokens` from Anthropic's `/v1/models/{id}` endpoint.
 *   3. ccstatusline-style regex parse of size hints in the model string (`[1M]`).
 *   4. 200k default.
 *
 * `configOverride` equal to the historical default (200k) is treated as a
 * sentinel "no override" so existing configs don't silently cap modern models.
 */
function resolveMaxTokens(model?: string, configOverride?: number, harnessWindow?: number): number {
    const max = resolveRawMaxTokens(model, configOverride, harnessWindow);
    // Docs, model-config: with CLAUDE_CODE_DISABLE_1M_CONTEXT=1, models with a
    // native 1M window are held at the 200K boundary and compact there.
    if (process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT === '1') return Math.min(max, 200_000);
    return max;
}

function resolveRawMaxTokens(model?: string, configOverride?: number, harnessWindow?: number): number {
    if (configOverride !== undefined && configOverride !== DEFAULT_CONTEXT_WINDOW_SIZE) {
        return getContextConfig(undefined, configOverride).maxTokens;
    }
    // The window Claude Code reports for this session (tool/Stop hooks,
    // 2.1.345+) already reflects entitlement and provider, which neither the
    // model table nor the models API can see.
    if (harnessWindow !== undefined && harnessWindow > 0) return harnessWindow;
    if (model) {
        const cached = readCachedMaxInputTokens(model);
        if (cached !== null) return cached;
    }
    return getContextConfig(model, null).maxTokens;
}

/** The ctx% denominator: the auto-compact point for this model's window
 *  (see autoCompactWindow), with where it came from. */
export function resolveAutoCompactWindow(
    model?: string,
    configOverride?: number,
    harnessWindow?: number,
    opts: { raised?: boolean; projectDir?: string } = {}
): { tokens: number; source: AutoCompactSource } {
    return autoCompactWindow(resolveMaxTokens(model, configOverride, harnessWindow), process.env, undefined, {
        model,
        raised: opts.raised,
        autoCompact: readAutoCompactEnabled(opts.projectDir),
        projectDir: opts.projectDir
    });
}

/**
 * The window for one session reading. `wasRaised` is what the session
 * remembered (see `autoWindowRaised` in session-state); a reading past 400K
 * on the 400K default raises it now. `raised` is what to remember next.
 */
export function resolveSessionWindow(
    model: string | undefined,
    configOverride: number | undefined,
    harnessWindow: number | undefined,
    ctx: ContextTokens | null,
    wasRaised: boolean,
    projectDir?: string
): { tokens: number; source: AutoCompactSource; raised: boolean } {
    let w = resolveAutoCompactWindow(model, configOverride, harnessWindow, { raised: wasRaised, projectDir });
    if (exceeds400kAuto(w.source, ctx)) w = resolveAutoCompactWindow(model, configOverride, harnessWindow, { raised: true, projectDir });
    return { ...w, raised: w.source === 'auto-raised' };
}

/**
 * True when a reading proves the session is not on a 400K window: the window
 * was resolved as `auto` 400K, yet the conversation holds more than 400K
 * tokens with no compaction since (a compact_boundary reading is post-compact
 * and never counts).
 */
export function exceeds400kAuto(source: AutoCompactSource, ctx: ContextTokens | null): boolean {
    return source === 'auto-400k' && ctx !== null && ctx.fromCompactBoundary !== true
        && ctx.contextLength > AUTO_400K_RAISED_ABOVE_TOKENS;
}

export function contextPercent(contextLength: number, usableTokens: number): number {
    if (usableTokens <= 0) return 0;
    return Math.min(100, Math.max(0, (contextLength / usableTokens) * 100));
}
