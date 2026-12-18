import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_CONFIG } from '../config';
import {
    isKeepaliveWakeNotification, isValidSessionId, latestActivityAt, waiterCommand, waiterStep, WAITER_DESCRIPTION
} from '../idle-wait';
import { KEEPALIVE_MARKER } from '../keepalive';

const WAIT = path.join(import.meta.dir, '..', 'idle-wait.ts');
const MIN = 60_000;

describe('waiterStep', () => {
    const base = { cfg: DEFAULT_CONFIG, startedAt: 0, parentAlive: true };

    test('waits while the session was active within interval_min', () => {
        const step = waiterStep({ ...base, nowMs: 29 * MIN, lastEventAt: 0 });
        expect(step.kind).toBe('wait');
    });

    test('fires once the session has been idle for interval_min', () => {
        const step = waiterStep({ ...base, nowMs: 30 * MIN, lastEventAt: 0 });
        expect(step.kind).toBe('done');
    });

    test('keeps waiting when the hooks have not stamped the session yet', () => {
        expect(waiterStep({ ...base, nowMs: 60 * MIN, lastEventAt: undefined }).kind).toBe('wait');
    });

    test('ends when the owning Claude process is gone', () => {
        expect(waiterStep({ ...base, parentAlive: false, nowMs: MIN, lastEventAt: 0 }).kind).toBe('done');
    });

    test('ends when keepalive is disabled in config', () => {
        const cfg = { ...DEFAULT_CONFIG, keepalive: { ...DEFAULT_CONFIG.keepalive, enabled: false } };
        expect(waiterStep({ ...base, cfg, nowMs: MIN, lastEventAt: MIN }).kind).toBe('done');
    });

    test('a waiter never outlives max_idle_hours, even without a session entry', () => {
        const nowMs = DEFAULT_CONFIG.keepalive.max_idle_hours * 3600_000 + MIN;
        expect(waiterStep({ ...base, nowMs, lastEventAt: undefined }).kind).toBe('done');
    });

    test('a long stretch of continuous activity never trips the lifetime cap', () => {
        // Started 13h ago, the session active a minute ago: an exit now would
        // wake a user who is working.
        const nowMs = (DEFAULT_CONFIG.keepalive.max_idle_hours + 1) * 3600_000;
        expect(waiterStep({ ...base, nowMs, lastEventAt: nowMs - MIN }).kind).toBe('wait');
    });
});

describe('waiterCommand / isValidSessionId', () => {
    test('quotes an absolute bin path and passes the session id', () => {
        const cmd = waiterCommand('abc-123');
        expect(cmd).toMatch(/^"\/.+\/bin\/pacekeeper-idle-wait" --session abc-123$/);
    });

    test('session ids are limited to safe characters', () => {
        expect(isValidSessionId('66f75e3f-d0dd-4878-8602-5a784b9ccfc9')).toBe(true);
        expect(isValidSessionId('a; rm -rf ~')).toBe(false);
        expect(isValidSessionId('')).toBe(false);
        expect(() => waiterCommand('x y')).toThrow();
    });
});

describe('isKeepaliveWakeNotification', () => {
    const note = (summary: string) => [
        '<task-notification>',
        '<task-id>bknnqb0ue</task-id>',
        '<tool-use-id>toolu_019t8AC9vqfTHQoEskJxAJki</tool-use-id>',
        '<output-file>/tmp/x/tasks/bknnqb0ue.output</output-file>',
        '<status>completed</status>',
        `<summary>${summary}</summary>`,
        '</task-notification>'
    ].join('\n');

    test('recognises the waiter completion notification (format observed live, 2.1.335)', () => {
        expect(isKeepaliveWakeNotification(note(`Background command "${WAITER_DESCRIPTION}" completed (exit code 0)`))).toBe(true);
    });

    test('description must start with the keepalive marker', () => {
        expect(WAITER_DESCRIPTION.startsWith(KEEPALIVE_MARKER)).toBe(true);
    });

    test('other background commands are real events', () => {
        expect(isKeepaliveWakeNotification(note('Background command "npm test" completed (exit code 1)'))).toBe(false);
    });

    test('a notification batched with anything else is not swallowed', () => {
        const ours = note(`Background command "${WAITER_DESCRIPTION}" completed (exit code 0)`);
        expect(isKeepaliveWakeNotification(`${ours}\n${note('Background command "build" completed (exit code 0)')}`)).toBe(false);
        expect(isKeepaliveWakeNotification(`${ours}\nplease also review the diff`)).toBe(false);
    });

    describe('recognised from the waiter output when the description drifted', () => {
        function withOutput(content: string, fn: (file: string) => void) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-wake-'));
            const file = path.join(dir, 'b1.output');
            fs.writeFileSync(file, content);
            try { fn(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
        }
        const noteWith = (file: string, summary: string) => note(summary).replace('/tmp/x/tasks/bknnqb0ue.output', file);

        test('a reworded description still counts when the output is the waiter marker line', () => {
            withOutput(`${KEEPALIVE_MARKER} session idle 30m\n`, file => {
                expect(isKeepaliveWakeNotification(noteWith(file, 'Background command "Start keepalive idle waiter" completed (exit code 0)'))).toBe(true);
            });
        });

        test('another command whose output merely mentions the marker is a real event', () => {
            withOutput(`grep results:\n${KEEPALIVE_MARKER} session idle 30m\n`, file => {
                expect(isKeepaliveWakeNotification(noteWith(file, 'Background command "grep" completed (exit code 0)'))).toBe(false);
            });
        });

        test('a missing output file is a real event', () => {
            expect(isKeepaliveWakeNotification(note('Background command "Start keepalive idle waiter" completed (exit code 0)'))).toBe(false);
        });

        test('a reworded notification batched with a user message is not swallowed', () => {
            withOutput(`${KEEPALIVE_MARKER} session idle 30m\n`, file => {
                expect(isKeepaliveWakeNotification(`${noteWith(file, 'Background command "waiter" completed')}\nalso, hi`)).toBe(false);
            });
        });
    });

    test('a user prompt quoting the notification is not a wake', () => {
        expect(isKeepaliveWakeNotification(`look at this: ${note(`Background command "${WAITER_DESCRIPTION}" completed`)}`)).toBe(false);
        expect(isKeepaliveWakeNotification(undefined)).toBe(false);
    });
});

describe('latestActivityAt', () => {
    test('counts subagent activity, which hooks record under sid:agentId', () => {
        const state = {
            'sess-a': { lastEventAt: 100 },
            'sess-a:agent-1': { lastEventAt: 500 },
            'sess-ab': { lastEventAt: 900 }
        };
        expect(latestActivityAt(state, 'sess-a')).toBe(500);
    });

    test('undefined when the session has no entry yet', () => {
        expect(latestActivityAt({ 'other': { lastEventAt: 5 } }, 'sess-a')).toBeUndefined();
    });
});

describe('pacekeeper-idle-wait process', () => {
    function sandbox(lastEventAt: number): string {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-wait-'));
        fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
        fs.writeFileSync(path.join(home, '.cache', 'cc-pacekeeper', 'session-state.json'),
            JSON.stringify({ 'sess-w': { sessionStartedAt: lastEventAt, lastEventAt } }));
        return home;
    }
    function run(home: string, args: string[], extraEnv: Record<string, string> = {}) {
        return spawnSync('bun', ['run', WAIT, ...args], {
            env: { ...process.env, HOME: home, PACEKEEPER_WAIT_POLL_MS: '20', CLAUDE_PID: String(process.pid), ...extraEnv },
            encoding: 'utf8', timeout: 20_000
        });
    }

    test('exits with a marker line once the session is idle, and clears its registry entry', () => {
        const home = sandbox(Date.now() - 31 * MIN);
        try {
            const res = run(home, ['--session', 'sess-w']);
            expect(res.status).toBe(0);
            expect(res.stdout).toContain(KEEPALIVE_MARKER);
            expect(res.stdout).toContain('idle');
            expect(fs.existsSync(path.join(home, '.cache', 'cc-pacekeeper', 'waiters', 'sess-w.json'))).toBe(false);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    test('a second waiter for the same session exits at once instead of doubling up', () => {
        const home = sandbox(Date.now());
        try {
            const dir = path.join(home, '.cache', 'cc-pacekeeper', 'waiters');
            fs.mkdirSync(dir, { recursive: true });
            // This test process stands in for a live first waiter.
            fs.writeFileSync(path.join(dir, 'sess-w.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
            const res = run(home, ['--session', 'sess-w']);
            expect(res.status).toBe(0);
            expect(res.stdout).toContain('already');
            // The live waiter's entry is left alone.
            expect(JSON.parse(fs.readFileSync(path.join(dir, 'sess-w.json'), 'utf8')).pid).toBe(process.pid);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    test('refuses a malformed session id', () => {
        const home = sandbox(Date.now());
        try {
            const res = run(home, ['--session', 'bad id']);
            expect(res.status).not.toBe(0);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });
});
