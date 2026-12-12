#!/usr/bin/env bun
import * as fs from 'fs';
import * as path from 'path';
import { bootstrapConfigIfMissing, loadConfig, type Config } from './config';
import { recordCrash } from './crash-log';
import { KEEPALIVE_MARKER } from './keepalive';
import { getAllSessionEntries } from './session-state';
import { stateDir } from './state';

/**
 * Idle-gated keepalive waiter. Claude starts it as a background Bash task
 * (`run_in_background`); it polls this session's lastEventAt and exits only
 * once the session has been idle for keepalive.interval_min. The exit is a
 * task-completion notification, which wakes the idle session for one
 * cache-warming turn.
 *
 * This replaced the recurring keepalive cron. A cron fires on the clock, so
 * it fired while the user was working too, and dropping those pings took a
 * UserPromptSubmit `decision: block` — which Claude Code always shows, and
 * which the desktop app turns into a "hook blocked your prompt" notification
 * on every device. A waiter cannot fire during activity, so nothing needs
 * blocking. Background Bash runs in both the CLI and the desktop app; plugin
 * monitors (the other always-on mechanism) do not start in the desktop app.
 *
 * Every exit wakes Claude, so the waiter exits only to fire, or when there is
 * nobody left to wake (owning process gone, keepalive disabled, lifetime cap).
 */

/** Background-task description. The wake notification quotes it verbatim, so
 * it is how tick.ts recognises the wake; it must start with the marker. */
export const WAITER_DESCRIPTION = `${KEEPALIVE_MARKER} idle waiter`;

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidSessionId(id: string): boolean {
    return SESSION_ID_RE.test(id);
}

export function idleWaitBinPath(): string {
    const root = process.env.CLAUDE_PLUGIN_ROOT;
    return root
        ? path.join(root, 'bin', 'pacekeeper-idle-wait')
        : path.resolve(import.meta.dir, '..', 'bin', 'pacekeeper-idle-wait');
}

/** The exact command Claude is told to run, and the only Bash command
 * approve.ts auto-approves for it. */
export function waiterCommand(sessionId: string): string {
    if (!isValidSessionId(sessionId)) throw new Error(`invalid session id: ${sessionId}`);
    return `"${idleWaitBinPath()}" --session ${sessionId}`;
}

// The whole prompt must be exactly one task notification for our waiter: a
// notification batched with a user message or another task's result must
// reach Claude as a real event, never be answered with one word.
const WAKE_RE = new RegExp(
    '^\\s*<task-notification>(?:(?!</task-notification>)[\\s\\S])*'
    + `<summary>Background command "${WAITER_DESCRIPTION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`
    + '(?:(?!</task-notification>)[\\s\\S])*</task-notification>\\s*$'
);

// Any lone task notification, capturing its output file.
const LONE_NOTE_RE = /^\s*<task-notification>((?:(?!<\/task-notification>)[\s\S])*)<\/task-notification>\s*$/;
const OUTPUT_FILE_RE = /<output-file>([^<]+)<\/output-file>/;

/**
 * Whether the prompt is exactly one completion notification of our waiter.
 * Recognised by the description Claude was told to give it, or, when Claude
 * reworded that description, by the task's output: the waiter prints one line
 * starting with the marker and nothing else. Without the fallback a reworded
 * description turns every wake into user activity, which resets the idle
 * anchor so keepalive never gives up while the user is away.
 */
export function isKeepaliveWakeNotification(prompt: string | undefined): boolean {
    if (prompt === undefined) return false;
    if (WAKE_RE.test(prompt)) return true;
    const file = OUTPUT_FILE_RE.exec(LONE_NOTE_RE.exec(prompt)?.[1] ?? '')?.[1]?.trim();
    if (!file || !path.isAbsolute(file)) return false;
    try {
        const fd = fs.openSync(file, 'r');
        try {
            const buf = Buffer.alloc(512);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            const lines = buf.subarray(0, n).toString('utf8').split('\n').filter(l => l.trim() !== '');
            return lines.length === 1 && lines[0]!.startsWith(KEEPALIVE_MARKER);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

export type WaiterStep = { kind: 'wait' } | { kind: 'done'; reason: string };

export function waiterStep(args: {
    cfg: Config;
    nowMs: number;
    startedAt: number;
    lastEventAt: number | undefined;
    parentAlive: boolean;
}): WaiterStep {
    const { cfg, nowMs, startedAt, lastEventAt } = args;
    if (!args.parentAlive) return { kind: 'done', reason: 'owning Claude process exited' };
    if (!cfg.keepalive.enabled) return { kind: 'done', reason: 'keepalive disabled in config' };
    // Lifetime cap only while the hooks have never stamped the session: with
    // an entry the idle exit comes first, and the keepalive turn's own idle
    // anchor gives up after max_idle_hours. Capping an active session's waiter
    // would wake a user who is working.
    if (lastEventAt === undefined && nowMs - startedAt >= cfg.keepalive.max_idle_hours * 3600_000) {
        return { kind: 'done', reason: `waiter reached max_idle_hours (${cfg.keepalive.max_idle_hours}h)` };
    }
    if (lastEventAt === undefined) return { kind: 'wait' };
    const idleMs = nowMs - lastEventAt;
    if (idleMs >= cfg.keepalive.interval_min * 60_000) {
        return { kind: 'done', reason: `session idle ${Math.floor(idleMs / 60_000)}m` };
    }
    return { kind: 'wait' };
}

/**
 * The session's latest activity: its main-thread entry or any subagent's
 * (`sid:agentId`, see stateKey). While a foreground subagent works the main
 * thread fires no hooks, so its entry alone would read as idle.
 */
export function latestActivityAt(state: Record<string, { lastEventAt: number }>, sessionId: string): number | undefined {
    let latest: number | undefined;
    for (const [key, entry] of Object.entries(state)) {
        if (key !== sessionId && !key.startsWith(`${sessionId}:`)) continue;
        if (latest === undefined || entry.lastEventAt > latest) latest = entry.lastEventAt;
    }
    return latest;
}

// ── Registry: one file per session, `{ pid, startedAt }`. Files are the
//    registry (same pattern as checkpoints/handoffs); a dead pid is stale. ──

function registryFile(sessionId: string): string {
    return path.join(stateDir(), 'waiters', `${sessionId}.json`);
}

function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        // EPERM: exists but not ours to signal — still alive.
        return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function readRegistry(sessionId: string): { pid: number; startedAt: number } | null {
    try {
        const raw = JSON.parse(fs.readFileSync(registryFile(sessionId), 'utf8')) as { pid?: unknown; startedAt?: unknown };
        return typeof raw.pid === 'number' && typeof raw.startedAt === 'number'
            ? { pid: raw.pid, startedAt: raw.startedAt }
            : null;
    } catch {
        return null;
    }
}

/** True when a live waiter is registered for the session. Read by the Stop hook. */
export function isWaiterAlive(sessionId: string): boolean {
    if (!isValidSessionId(sessionId)) return false;
    const entry = readRegistry(sessionId);
    return entry !== null && entry.pid !== process.pid && pidAlive(entry.pid);
}

/** Live and stale registry entries, for doctor. */
export function listWaiters(): { sessionId: string; alive: boolean; startedAt: number }[] {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(stateDir(), 'waiters')); } catch { return []; }
    const out: { sessionId: string; alive: boolean; startedAt: number }[] = [];
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const sessionId = name.slice(0, -'.json'.length);
        const entry = readRegistry(sessionId);
        if (entry) out.push({ sessionId, alive: pidAlive(entry.pid), startedAt: entry.startedAt });
    }
    return out;
}

function removeOwnRegistry(sessionId: string): void {
    const entry = readRegistry(sessionId);
    if (entry && entry.pid === process.pid) {
        try { fs.rmSync(registryFile(sessionId)); } catch { /* already gone */ }
    }
}

function parentAlive(): boolean {
    const pid = Number(process.env.CLAUDE_PID);
    return Number.isInteger(pid) && pid > 0 ? pidAlive(pid) : true;
}

async function main(): Promise<void> {
    const i = process.argv.indexOf('--session');
    const sessionId = i >= 0 ? process.argv[i + 1] ?? '' : '';
    if (!isValidSessionId(sessionId)) {
        process.stderr.write('pacekeeper-idle-wait: --session <id> required\n');
        process.exitCode = 2;
        return;
    }
    bootstrapConfigIfMissing();

    if (isWaiterAlive(sessionId)) {
        console.log(`${KEEPALIVE_MARKER} a waiter is already running for this session`);
        return;
    }
    const startedAt = Date.now();
    fs.mkdirSync(path.dirname(registryFile(sessionId)), { recursive: true });
    fs.writeFileSync(registryFile(sessionId), JSON.stringify({ pid: process.pid, startedAt }));
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
        process.on(sig, () => { removeOwnRegistry(sessionId); process.exit(0); });
    }

    const pollMs = Number(process.env.PACEKEEPER_WAIT_POLL_MS) || 30_000;
    for (;;) {
        const step = waiterStep({
            cfg: loadConfig(),
            nowMs: Date.now(),
            startedAt,
            lastEventAt: latestActivityAt(getAllSessionEntries(), sessionId),
            parentAlive: parentAlive()
        });
        if (step.kind === 'done') {
            removeOwnRegistry(sessionId);
            console.log(`${KEEPALIVE_MARKER} ${step.reason}`);
            return;
        }
        await new Promise(r => setTimeout(r, pollMs));
    }
}

if (import.meta.main) {
    main().catch(e => {
        recordCrash('idle-wait', e);
        process.exitCode = 1;
    });
}
