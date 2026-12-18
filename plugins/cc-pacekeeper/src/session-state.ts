import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { stateDir } from './state';

/**
 * Per-session mutable state (timestamps, AFK/keepalive bookkeeping), kept in
 * ~/.cache/cc-pacekeeper/session-state.json — same dir + conventions as
 * state.ts (safeParse → {} fallback, non-fatal writes). Keyed by session_id.
 */

const AfkSchema = z.object({
    awayFrom: z.number(),   // epoch ms of lastEventAt when the gap opened
    surfaced: z.boolean()   // whether the AFK-return line was already shown
});

const KeepaliveSchema = z.object({
    pendingTaskId: z.string().optional(),
    scheduledAt: z.number().optional(),
    // Idle-start anchor for the give-up check. Each passthrough ping turn ends
    // with a Stop that bumps lastEventAt, so `now - lastEventAt` alone never
    // grows past ~interval_min; this survives across ping turns and is cleared
    // by the next real user prompt.
    idleSince: z.number().optional()
});

const SessionEntrySchema = z.object({
    sessionStartedAt: z.number(),
    lastEventAt: z.number(),
    lastTimestampInjectedAt: z.number().optional(),
    afk: AfkSchema.optional(),
    keepalive: KeepaliveSchema.optional(),
    // Last time the Stop branch actually emitted a keepalive schedule directive.
    // Debounces re-emission so an ignored directive doesn't re-fire every turn.
    lastKeepaliveDirectiveAt: z.number().optional(),
    // The context window Claude Code last reported for this session (tool and
    // Stop hooks only), tagged with its model so a model switch drops it.
    // Lets UserPromptSubmit, which carries no window, use the real one.
    harnessContextWindow: z.object({ model: z.string(), size: z.number() }).optional(),
    // Snapshot of the 5h block % at SubagentStart, stashed on the AGENT's own
    // (session:agentId) keyed entry so SubagentStop can compute the burn delta.
    blockPctAtStart: z.number().optional(),
    // Accumulated on the MAIN entry: sum of per-agent burn deltas across all
    // subagent runs this block, and how many runs contributed. Approximate —
    // parallel subagent deltas overlap in wall-clock time.
    agentBurnPct: z.number().optional(),
    agentRuns: z.number().optional(),
    // Which block (blockResetKey in tick.ts) the burn accumulators belong to:
    // the sum restarts on rollover and display is gated on a match.
    agentBurnResetAt: z.string().optional(),
    // Auto-loop (main only) idempotency: the block resetsAt value that was
    // active the last time the auto directive fired. Fire only when the
    // current block's resetsAt differs from this.
    lastAutoFireResetAt: z.string().optional(),
    // [G4] ctx auto-save crossing-based re-arm: armed once the ctx-critical
    // directive fires; cleared once a later tick observes ctx below warn
    // (i.e. compaction happened), allowing the next climb to re-fire.
    ctxAutoSaveArmed: z.boolean().optional(),
    // Which UsageError kind was already surfaced to this session (once-per-
    // session gate for the "usage meters unavailable" note).
    usageErrorSurfaced: z.string().optional(),
    // Highest checkpoint-reminder level already emitted per meter, keyed to the
    // block/window (resetKey) that level belongs to. The reminder fires only
    // when the current level strictly exceeds the covered level; the entry
    // re-arms when resetKey changes (block/window rollover). Prevents the
    // "limits remain elevated" directive from re-firing every debounce.
    reminderCoverage: z.record(
        z.string(),   // meter
        z.object({ level: z.enum(['none', 'notify', 'warn', 'critical']), resetKey: z.string() })
    ).optional(),
    // Away-routing (Issue 2): whether the standing "route replies to the
    // preferred channel while away" directive was already surfaced for the
    // current away episode. Set on emit; cleared when a tick sees presence
    // back online. Injected once per episode because it is a STANDING
    // instruction, not a per-turn action.
    awayRouteSurfaced: z.boolean().optional(),
    // The canonical id (`canonicalModelId`) of the model this session was seen
    // running past 400K tokens on without compacting while its window resolved
    // to the 400K `auto` default: the session is really on a larger window (a resume already past 400K, a
    // scheduled task, an older Claude Code, a size saved only to a claude.ai
    // account), so the 1M compaction point applies. Cleared on compaction.
    autoWindowRaised: z.string().optional(),
    // The one-line "window switched to ~967K" note, waiting for a tick that is
    // not a Stop (a Stop that carries context re-opens the turn). 'after-critical'
    // when a context-critical notice had been sent before the switch.
    windowRaisedNote: z.enum(['plain', 'after-critical']).optional()
});

export type SessionEntry = z.infer<typeof SessionEntrySchema>;

const SessionStateSchema = z.record(z.string(), SessionEntrySchema);
type SessionState = z.infer<typeof SessionStateSchema>;

const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function sessionStateFile(): string {
    return path.join(stateDir(), 'session-state.json');
}

function readState(): SessionState {
    try {
        const parsed = SessionStateSchema.safeParse(JSON.parse(fs.readFileSync(sessionStateFile(), 'utf8')));
        return parsed.success ? parsed.data : {};
    } catch {
        return {};
    }
}

function writeState(state: SessionState, now: number): void {
    // Prune stale sessions on write to bound the file.
    for (const [sid, entry] of Object.entries(state)) {
        if (now - entry.lastEventAt > PRUNE_AFTER_MS) delete state[sid];
    }
    try {
        const d = stateDir();
        if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(sessionStateFile(), JSON.stringify(state));
    } catch {
        // Non-fatal; state just resets next call.
    }
}

/** Read every session's entry (main thread and `sid:agentId`) without mutating. */
export function getAllSessionEntries(): SessionState {
    return readState();
}

/** Read a session's entry without mutating. */
export function getSessionEntry(sessionId: string): SessionEntry | undefined {
    return readState()[sessionId];
}

/**
 * Record an event for this session and return the entry as it was *before*
 * this event's lastEventAt was bumped (so callers can compute the idle gap),
 * plus the updated entry.
 */
export interface TouchResult {
    /** lastEventAt before this touch, or null if the session is new. */
    previousEventAt: number | null;
    entry: SessionEntry;
}

export function touchSession(sessionId: string, now: number): TouchResult {
    const state = readState();
    const existing = state[sessionId];
    const previousEventAt = existing ? existing.lastEventAt : null;
    const entry: SessionEntry = existing
        ? { ...existing, lastEventAt: now }
        : { sessionStartedAt: now, lastEventAt: now };
    state[sessionId] = entry;
    writeState(state, now);
    return { previousEventAt, entry };
}

/** Merge fields into a session entry and persist. Creates the entry if absent. */
export function updateSession(sessionId: string, now: number, patch: Partial<SessionEntry>): SessionEntry {
    const state = readState();
    const existing = state[sessionId] ?? { sessionStartedAt: now, lastEventAt: now };
    const entry: SessionEntry = { ...existing, ...patch };
    state[sessionId] = entry;
    writeState(state, now);
    return entry;
}
