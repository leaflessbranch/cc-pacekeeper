import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WAITER_DESCRIPTION } from '../idle-wait';

const TICK = path.join(import.meta.dir, '..', 'tick.ts');

// The developer's own cache-TTL settings would switch keepalive off.
function isolatedEnv(home: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
    for (const k of ['DISABLE_PROMPT_CACHING', 'FORCE_PROMPT_CACHING_5M', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'ENABLE_PROMPT_CACHING_1H', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_SESSION_ATTENDED']) delete env[k];
    return env;
}

/**
 * A keepalive turn arrives as a UserPromptSubmit: the idle waiter's completion
 * notification, or a prompt starting with the marker (legacy cron, bridge
 * one-shot). It is a system event, not user activity: it must not overwrite
 * lastEventAt (which would destroy the real idle-start time), must not surface
 * a "you were away" line, and is never blocked — a block is shown to the user
 * and pushed to every device by the desktop app.
 */
const MARKER = '[pacekeeper-keepalive]';

function runTick(home: string, payload: Record<string, unknown>, env: Record<string, string> = {}): string {
    const res = spawnSync('bun', ['run', TICK], {
        input: JSON.stringify(payload),
        env: { ...isolatedEnv(home), ...env },
        encoding: 'utf8'
    });
    return res.stdout ?? '';
}

function stateFile(home: string): string {
    return path.join(home, '.cache', 'cc-pacekeeper', 'session-state.json');
}

function seedSandbox(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ping-'));
    fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
        path.join(home, '.cache', 'cc-pacekeeper', 'usage.json'),
        JSON.stringify({
            sessionUsage: 45,
            sessionResetAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
            weeklyUsage: 40,
            fetchedAt: Date.now()
        })
    );
    return home;
}

describe('keepalive ping transparency', () => {
    test('an idle ping passes through guidance without touching idle state', () => {
        const home = seedSandbox();
        // Establish an idle-start: a prior Stop stamped lastEventAt well in the past.
        const idleStart = Date.now() - 40 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: idleStart - 60_000, lastEventAt: idleStart }
        }));

        const out = runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: `${MARKER} Cache-warming ping. Reply with a single word.`
        });

        // No AFK line, no heartbeat. 40m idle → idle guidance, never a block.
        // No pending work (require_pending default) → no waiter to start.
        expect(out).not.toContain('were away');
        expect(out).not.toContain('"decision":"block"');
        expect(out).toContain(MARKER);
        expect(out).toContain('idle');
        expect(out).toContain('Reply with a single word');
        expect(out).not.toContain('run_in_background');

        // lastEventAt is preserved: the ping did not overwrite the idle-start.
        // The passthrough stamps keepalive.idleSince so idle time accumulates
        // across ping turns (whose Stops bump lastEventAt).
        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        expect(state['sess-1'].lastEventAt).toBe(idleStart);
        expect(state['sess-1'].keepalive.idleSince).toBe(idleStart);

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a ping while the user is active is answered with one word, never blocked, no state mutation', () => {
        const home = seedSandbox();
        // lastEventAt only 30s ago → user active.
        const recent = Date.now() - 30_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: recent - 60_000, lastEventAt: recent }
        }));

        const out = runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: `${MARKER} Cache-warming ping.`
        });

        const parsed = JSON.parse(out);
        expect(parsed.decision).toBeUndefined();
        expect(parsed.hookSpecificOutput.additionalContext).toContain('single word');
        expect(parsed.hookSpecificOutput.additionalContext).not.toContain('run_in_background');
        // Still no state mutation.
        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        expect(state['sess-1'].lastEventAt).toBe(recent);

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a ping after max_idle_hours stops the waiter chain and deletes a legacy cron', () => {
        const home = seedSandbox();
        // Realistic long-idle shape: earlier ping turns kept bumping lastEventAt
        // (only 40m ago), but idleSince — stamped by the first passthrough ping —
        // is 13 hours old, exceeding the default max_idle_hours (12).
        const idleStart = Date.now() - 13 * 3600_000;
        const lastPingTurn = Date.now() - 40 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': {
                sessionStartedAt: idleStart - 60_000,
                lastEventAt: lastPingTurn,
                keepalive: { idleSince: idleStart }
            }
        }));

        // A legacy recurring keepalive cron is still scheduled in this transcript.
        const transcript = path.join(home, 't.jsonl');
        fs.writeFileSync(transcript, [
            { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'CronCreate', input: { cron: '13,43 * * * *', recurring: true, prompt: `${MARKER} warm` } }] } },
            { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'Scheduled job abc12345.' }] } }
        ].map(e => JSON.stringify(e)).join('\n') + '\n');

        const out = runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            transcript_path: transcript,
            prompt: `${MARKER} Cache-warming ping.`
        });

        expect(out).toContain(MARKER);
        expect(out).toContain('Do NOT restart the idle waiter');
        expect(out).toContain('CronDelete');
        expect(out).toContain('abc12345');
        expect(out).not.toContain('run_in_background');
        expect(out).toMatch(/idle over \d+ hours/);

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a genuine prompt after idle DOES update state (control)', () => {
        const home = seedSandbox();
        const idleStart = Date.now() - 40 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: idleStart - 60_000, lastEventAt: idleStart }
        }));

        runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: 'a real message from the user'
        });

        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        // A real prompt advances lastEventAt past the old idle-start.
        expect(state['sess-1'].lastEventAt).toBeGreaterThan(idleStart);

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a prompt quoting the marker mid-text (idle) is not treated as a ping', () => {
        // Regression: a pasted subagent report or user message that merely
        // QUOTES the marker must pass through as a real prompt, not be
        // misclassified as a system keepalive ping.
        const home = seedSandbox();
        const idleStart = Date.now() - 40 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: idleStart - 60_000, lastEventAt: idleStart }
        }));

        const out = runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: `examine this: "${MARKER} ping suppressed"`
        });

        // Not treated as a ping: no block decision, no keepalive guidance.
        expect(out).not.toContain('"decision":"block"');
        expect(out).not.toContain('keepalive turn');

        // Real prompt: lastEventAt advances past the old idle-start, proving it
        // went through the normal per-prompt heartbeat path.
        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        expect(state['sess-1'].lastEventAt).toBeGreaterThan(idleStart);

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a prompt quoting the marker mid-text (active) is not blocked either', () => {
        // Regression (observed live): subagent completion notifications whose
        // reports quoted the keepalive marker were suppressed and lost because
        // the gate matched on `.includes` instead of a start anchor.
        const home = seedSandbox();
        const recent = Date.now() - 30_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: recent - 60_000, lastEventAt: recent }
        }));

        const out = runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: `subagent report: "${MARKER} ping suppressed — user active"`
        });

        expect(out).not.toContain('"decision":"block"');

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a real prompt clears keepalive.idleSince', () => {
        const home = seedSandbox();
        const idleStart = Date.now() - 40 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': {
                sessionStartedAt: idleStart - 60_000,
                lastEventAt: idleStart,
                keepalive: { idleSince: idleStart }
            }
        }));

        runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: 'back at the keyboard'
        });

        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        expect(state['sess-1'].keepalive?.idleSince).toBeUndefined();

        fs.rmSync(home, { recursive: true, force: true });
    });

    const wake = (summary: string) => [
        '<task-notification>',
        '<task-id>bknnqb0ue</task-id>',
        '<output-file>/tmp/tasks/bknnqb0ue.output</output-file>',
        '<status>completed</status>',
        `<summary>${summary}</summary>`,
        '</task-notification>'
    ].join('\n');

    test('the idle waiter\'s wake restarts the waiter in the same turn, without touching idle state', () => {
        const home = seedSandbox();
        // Pending work, so require_pending (default) wants keepalive.
        const ckpt = path.join(home, 'proj', '.claude-checkpoints');
        fs.mkdirSync(ckpt, { recursive: true });
        fs.writeFileSync(path.join(ckpt, 'default-2026-07-04T10-00-00.md'),
            '---\nstatus: active\ncreated_at: 2026-07-04T10:00:00.000Z\n---\n\nwork in progress\n');
        const idleStart = Date.now() - 31 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: idleStart - 60_000, lastEventAt: idleStart }
        }));

        const payload = {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: wake(`Background command "${WAITER_DESCRIPTION}" completed (exit code 0)`)
        };
        // Not in an unattended run, which would stay open for the new waiter.
        expect(runTick(home, payload, { CLAUDE_CODE_SESSION_ATTENDED: '0' })).not.toContain('run_in_background');
        const out = runTick(home, payload);

        expect(out).not.toContain('were away');
        expect(out).toContain('keepalive turn');
        expect(out).toContain('run_in_background: true');
        expect(out).toContain('--session sess-1');
        expect(out).toContain('Then reply with a single word');
        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        expect(state['sess-1'].lastEventAt).toBe(idleStart);
        expect(state['sess-1'].keepalive.idleSince).toBe(idleStart);

        fs.rmSync(home, { recursive: true, force: true });
    });

    test('a wake batched with a real message is handled as a real prompt', () => {
        const home = seedSandbox();
        const idleStart = Date.now() - 31 * 60_000;
        fs.writeFileSync(stateFile(home), JSON.stringify({
            'sess-1': { sessionStartedAt: idleStart - 60_000, lastEventAt: idleStart }
        }));

        const out = runTick(home, {
            session_id: 'sess-1',
            hook_event_name: 'UserPromptSubmit',
            cwd: path.join(home, 'proj'),
            prompt: `${wake(`Background command "${WAITER_DESCRIPTION}" completed (exit code 0)`)}\nalso, what's next?`
        });

        expect(out).not.toContain('keepalive turn');
        const state = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
        expect(state['sess-1'].lastEventAt).toBeGreaterThan(idleStart);

        fs.rmSync(home, { recursive: true, force: true });
    });
});
