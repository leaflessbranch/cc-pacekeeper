import * as fs from 'fs';
import { z } from 'zod';
import { keepaliveUseless, type CacheTtl } from './cache-ttl';
import type { Config } from './config';
import type { Snapshot } from './thresholds';

/**
 * AFK cache keepalive. While the user is idle, an idle-gated background waiter
 * (src/idle-wait.ts) wakes the session for a trivial turn every
 * ~interval_min minutes to keep the prompt cache (and, near a 5h block
 * boundary, the block) warm; after max_idle_hours the waiter is not restarted.
 *
 * Keepalive used to be a recurring cron job. The cron scan below survives to
 * find and delete those legacy jobs (and to approve their deletion): a cron
 * fires while the user works too, and the hook could only drop those pings
 * with a user-visible block.
 */

export const KEEPALIVE_MARKER = '[pacekeeper-keepalive]';

/** A tool_use block in an assistant turn. */
const ToolUseSchema = z.object({
    type: z.literal('tool_use'),
    id: z.string().optional(),           // the tool_use id (correlates to its result)
    name: z.string(),
    input: z.record(z.string(), z.unknown()).optional()
});

// Any transcript entry with a message.content array (assistant OR user turn).
const EntrySchema = z.object({
    timestamp: z.string().optional(),
    message: z.object({
        content: z.array(z.unknown()).optional()
    }).optional()
});

/** A tool_result block (in a user turn) carrying a tool's output text. */
const ToolResultSchema = z.object({
    type: z.literal('tool_result'),
    tool_use_id: z.string().optional(),
    content: z.unknown().optional()
});

export interface KeepaliveState {
    /** Whether a keepalive recurring job appears scheduled and not yet deleted. */
    hasPending: boolean;
    /**
     * The task id of the pending keepalive job, if it could be recovered
     * from the CronCreate tool_result. Undefined is normal — CronCreate's INPUT
     * carries no id (it's system-assigned and only appears in the result), so
     * this is best-effort. Callers must not require it.
     */
    pendingTaskId?: string;
    /** ISO/string timestamp the pending job was created, if known. */
    createdAt?: string;
}

interface ToolUse { id?: string; name: string; input: Record<string, unknown> }

function blocksOf(obj: unknown): { uses: ToolUse[]; results: { toolUseId?: string; text: string }[] } {
    const uses: ToolUse[] = [];
    const results: { toolUseId?: string; text: string }[] = [];
    const entry = EntrySchema.safeParse(obj);
    const content = entry.success ? (entry.data.message?.content ?? []) : [];
    for (const block of content) {
        const u = ToolUseSchema.safeParse(block);
        if (u.success) { uses.push({ id: u.data.id, name: u.data.name, input: u.data.input ?? {} }); continue; }
        const r = ToolResultSchema.safeParse(block);
        if (r.success) {
            const text = typeof r.data.content === 'string'
                ? r.data.content
                : JSON.stringify(r.data.content ?? '');
            results.push({ toolUseId: r.data.tool_use_id, text });
        }
    }
    return { uses, results };
}

// A cron job id is the 8-char token CronCreate returns. Pull it out of a result
// blob heuristically (e.g. "Scheduled job abc12345" / "id: abc12345").
function extractJobId(text: string): string | undefined {
    const m = /\b([a-zA-Z0-9]{8})\b/.exec(text.replace(/[a-f0-9]{16,}/gi, ' '));
    return m ? m[1] : undefined;
}

/**
 * Reconstruct marker-scoped cron state from the transcript (forward in time).
 * A job is "pending" when the newest marker-carrying CronCreate has not been
 * followed by a CronDelete of the job id it returned. Generalized from the
 * keepalive-only version so the same forward-scan logic serves both the
 * keepalive marker and RESUME_MARKER (auto-loop wake scheduling) without
 * duplicating the create→result→delete correlation dance.
 *
 * NOTE: CronCreate's INPUT has no id — the id is only in its tool_result — so we
 * best-effort correlate create→result→delete. When the id can't be recovered we
 * still report hasPending=true (marker present) but leave pendingTaskId unset.
 */
export function scanMarkerCreates(transcriptPath: string, marker: string, opts: { recurringOnly?: boolean } = {}): KeepaliveState {
    let raw: string;
    try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return { hasPending: false }; }

    // First pass forward: collect marker-carrying CronCreate tool_use ids, and
    // map every tool_use_id → its result text, and every deleted job id.
    const markerCreates: { toolUseId?: string; createdAt?: string }[] = [];
    const resultByUseId = new Map<string, string>();
    const deletedJobIds = new Set<string>();

    for (const line of raw.split('\n')) {
        if (!line) continue;
        let obj: unknown;
        try { obj = JSON.parse(line); } catch { continue; }
        const ts = (obj as { timestamp?: string }).timestamp;
        const { uses, results } = blocksOf(obj);
        for (const use of uses) {
            if (use.name === 'CronCreate') {
                const prompt = use.input.prompt;
                if (typeof prompt === 'string' && prompt.includes(marker)
                    && (!opts.recurringOnly || use.input.recurring === true)) {
                    markerCreates.push({ toolUseId: use.id, createdAt: ts });
                }
            } else if (use.name === 'CronDelete') {
                const id = use.input.id;
                if (typeof id === 'string') deletedJobIds.add(id);
            }
        }
        for (const res of results) {
            if (res.toolUseId) resultByUseId.set(res.toolUseId, res.text);
        }
    }

    if (markerCreates.length === 0) return { hasPending: false };

    // The most recent marker create wins.
    const latest = markerCreates[markerCreates.length - 1]!;
    const jobId = latest.toolUseId ? extractJobId(resultByUseId.get(latest.toolUseId) ?? '') : undefined;
    if (jobId && deletedJobIds.has(jobId)) return { hasPending: false };

    return { hasPending: true, pendingTaskId: jobId, createdAt: latest.createdAt };
}

/** Keepalive-specific wrapper over scanMarkerCreates, kept for callers/tests
 * that only care about the keepalive marker. */
export function scanKeepaliveState(transcriptPath: string): KeepaliveState {
    return scanMarkerCreates(transcriptPath, KEEPALIVE_MARKER);
}

/** A legacy RECURRING keepalive cron, from the transcript (older Claude Code
 * without session_crons). One-shot marker crons (the near-reset bridge's
 * safety net) are not legacy keepalive and must survive the migration. */
export function scanLegacyKeepaliveCron(transcriptPath: string): KeepaliveState {
    return scanMarkerCreates(transcriptPath, KEEPALIVE_MARKER, { recurringOnly: true });
}

const SessionCronSchema = z.object({ id: z.string(), prompt: z.string().optional(), recurring: z.boolean().optional() });

/**
 * KeepaliveState from the Stop hook's `session_crons` — the harness's own
 * registry, so it survives /clear and resume where a transcript scan can't.
 * Null when the field is absent (older Claude Code): callers fall back to
 * scanKeepaliveState. Entries are validated one by one; a malformed one is
 * skipped, never fatal. Marker must anchor the prompt start, same rule as
 * everywhere else (a prompt merely quoting the marker is not a keepalive).
 */
export function keepaliveStateFromCrons(crons: unknown[] | undefined, marker: string): KeepaliveState | null {
    if (crons === undefined) return null;
    for (const raw of crons) {
        const c = SessionCronSchema.safeParse(raw);
        if (!c.success) continue;
        // One-shots (recurring: false) are not keepalive jobs to migrate.
        if (c.data.recurring === false) continue;
        if ((c.data.prompt ?? '').trimStart().startsWith(marker)) {
            return { hasPending: true, pendingTaskId: c.data.id };
        }
    }
    return { hasPending: false };
}

/** True when the account is drawing on usage credits and the cache TTL is short
 * (5m) rather than the subscription 1h — keepalive is pointless/off then.
 * Heuristic (user-approved): extra usage enabled AND a plan meter is exhausted. */
export function onUsageCredits(snap: Snapshot): boolean {
    if (!snap.extraUsage?.enabled) return false;
    return snap.readings.some(r =>
        (r.meter === 'five_hour' || r.meter === 'weekly' || r.meter === 'weekly_sonnet' || r.meter === 'weekly_opus')
        && r.percent >= 100
    );
}

export interface KeepaliveDecision {
    /** Directive text to inject, or null for nothing. */
    directive: string | null;
}

/**
 * At ping-fire time, idle is measurable: gapMs = now - lastEventAt is the true
 * gap since the last real event. 'block' means the user is active and the
 * keepalive turn should be as cheap as possible; 'passthrough' means idle.
 * Nothing is blocked hook-side any more: a UserPromptSubmit block is always
 * shown to the user, and the desktop app pushes it to every device. The name
 * is kept because the Codex package gates its queued pings on the same rule
 * (tests/parity pins the two together).
 *
 * The gate is min(idle_threshold_min, interval_min * 0.8): normally the idle
 * threshold, but never above the ping interval itself, so a short interval_min
 * can't make every ping read as "active".
 */
export function pingGate(gapMs: number, cfg: Config): 'block' | 'passthrough' {
    const thresholdMin = Math.min(
        cfg.time.idle_threshold_min,
        cfg.keepalive.interval_min * 0.8
    );
    return gapMs < thresholdMin * 60_000 ? 'block' : 'passthrough';
}

/** Instruction to delete a legacy recurring keepalive cron job. */
export function legacyCronDeleteText(state: KeepaliveState): string {
    const ref = state.pendingTaskId
        ? `the recurring keepalive cron job with id ${state.pendingTaskId}`
        : `the recurring cron job whose prompt starts with ${KEEPALIVE_MARKER} (use CronList to find it)`;
    return `${KEEPALIVE_MARKER} Keepalive no longer uses cron: delete ${ref} via CronDelete.`;
}

/**
 * Ensure exactly one idle waiter runs, and migrate a legacy keepalive cron.
 * Returns the directive text, or null when nothing needs doing.
 *
 * Called on Stop (every turn-end) and on the keepalive wake turn itself, so a
 * fired waiter is restarted in the same turn rather than by re-opening the
 * turn from Stop. `waiterAlive` is the idempotency: while one runs, nothing is
 * emitted; tick.ts additionally debounces Stop emission by interval_min so an
 * ignored directive doesn't re-fire every Stop forever.
 *
 * The legacy cron is deleted whatever the keepalive conditions: left alone it
 * keeps firing on the clock, including while the user works.
 */
export function keepaliveDirective(args: {
    cfg: Config;
    snap: Snapshot;
    waiterAlive: boolean;
    legacyCron: KeepaliveState;
    waiter: { command: string; description: string };
    hasPendingWork?: boolean;
    /** The main conversation's configured cache TTL (cache-ttl.ts). */
    cacheTtl?: CacheTtl;
    /** Nobody is at this session (`claude -p`, SDK). Such a process stays open
     * until its background commands exit, so a waiter would hold it up. */
    unattended?: boolean;
}): KeepaliveDecision {
    const { cfg, snap } = args;
    const parts: string[] = [];
    if (args.legacyCron.hasPending) parts.push(legacyCronDeleteText(args.legacyCron));

    const wanted = cfg.keepalive.enabled
        && !args.unattended
        && !(cfg.keepalive.require_pending && args.hasPendingWork === false)
        && !onUsageCredits(snap)
        // On a 5-minute TTL (or no caching) the cache is gone long before a ping.
        && !keepaliveUseless(args.cacheTtl ?? 'default')
        // Keepalive only makes sense with a readable subscription usage cache.
        && snap.readings.some(r => r.meter === 'five_hour' || r.meter.startsWith('weekly'));
    if (wanted && !args.waiterAlive) {
        const mins = cfg.keepalive.interval_min;
        parts.push([
            `${KEEPALIVE_MARKER} To keep the prompt cache warm while the user is idle, start the keepalive idle waiter once:`,
            `call Bash with run_in_background: true, description "${args.waiter.description}", and exactly this command: ${args.waiter.command}`,
            `It exits only after ~${mins} minutes with no activity in this session; its completion notification wakes you for one keepalive turn.`,
            'Do not poll it, read its output, or start a second one.'
        ].join(' '));
    }
    return { directive: parts.length > 0 ? parts.join('\n') : null };
}
