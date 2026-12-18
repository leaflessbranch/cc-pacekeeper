import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TICK = path.join(import.meta.dir, '..', 'tick.ts');

// The developer's own cache-TTL settings would switch keepalive off.
function isolatedEnv(home: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
    for (const k of ['DISABLE_PROMPT_CACHING', 'FORCE_PROMPT_CACHING_5M', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'ENABLE_PROMPT_CACHING_1H', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_SESSION_ATTENDED']) delete env[k];
    return env;
}

/**
 * Regression guard for the bug where the Stop hook never scheduled the AFK
 * cache keepalive. The keepalive schedule directive only makes sense when the
 * user is idle, and Stop is the one hook that fires at idle — but the Stop
 * branch in tick.ts never called keepaliveDirective, so the schedule directive
 * was never emitted anywhere (UserPromptSubmit hardcodes userIsIdle:false,
 * which only ever cancels). The keepalive appeared to "not fire" because it was
 * never scheduled in the first place.
 *
 * We run the real tick binary with a Stop payload under a sandboxed HOME and a
 * staged subscription usage cache, and assert the schedule directive is emitted.
 */

// keepalive.require_pending (default true) suppresses the directive unless
// there's an active checkpoint lane or a paused handoff — stage a minimal
// active checkpoint so these tests still exercise the "idle + emits" path.
function writePendingCheckpoint(cwd: string): void {
    const dir = path.join(cwd, '.claude-checkpoints');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'default-2026-07-04T10-00-00.md'),
        '---\nstatus: active\ncreated_at: 2026-07-04T10:00:00.000Z\n---\n\nwork in progress\n'
    );
}
function runStopTick(home: string, extra: Record<string, unknown> = {}, env: Record<string, string> = {}): string {
    const res = spawnSync('bun', ['run', TICK], {
        input: JSON.stringify({
            session_id: 'ka-wiring',
            hook_event_name: 'Stop',
            cwd: path.join(home, 'proj'),
            transcript_path: path.join(home, 't.jsonl'),
            ...extra
        }),
        env: { ...isolatedEnv(home), ...env },
        encoding: 'utf8'
    });
    return res.stdout ?? '';
}

describe('Stop hook keepalive wiring', () => {
    test('Stop emits the schedule directive when idle with a subscription usage cache', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
        fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        // Subscription usage cache: five_hour reading present, not on credits.
        fs.writeFileSync(
            path.join(home, '.cache', 'cc-pacekeeper', 'usage.json'),
            JSON.stringify({
                sessionUsage: 45,
                sessionResetAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
                weeklyUsage: 40,
                fetchedAt: Date.now()
            })
        );
        // Minimal transcript so the transcript_path branch runs (no pending keepalive).
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        writePendingCheckpoint(path.join(home, 'proj'));

        const out = runStopTick(home);
        fs.rmSync(home, { recursive: true, force: true });

        expect(out).toContain('[pacekeeper-keepalive]');
        expect(out).toContain('run_in_background: true');
        expect(out).toMatch(/bin\/pacekeeper-idle-wait\\?" --session ka-wiring/);
        expect(out).not.toContain('CronCreate');
        expect(out).toContain('idle');
    });

    test('an unattended run (claude -p, SDK) gets no waiter: the process would wait for it to exit', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
        fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
        fs.writeFileSync(
            path.join(home, '.cache', 'cc-pacekeeper', 'usage.json'),
            JSON.stringify({
                sessionUsage: 45,
                sessionResetAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
                weeklyUsage: 40,
                fetchedAt: Date.now()
            })
        );
        fs.writeFileSync(path.join(home, 't.jsonl'), '');
        writePendingCheckpoint(path.join(home, 'proj'));

        const unattended = runStopTick(home, {}, { CLAUDE_CODE_SESSION_ATTENDED: '0' });
        // A legacy keepalive cron is still deleted there.
        const legacy = runStopTick(home, {
            session_id: 'ka-legacy',
            session_crons: [{ id: 'abc12345', recurring: true, prompt: '[pacekeeper-keepalive] ping' }]
        }, { CLAUDE_CODE_SESSION_ATTENDED: '0' });
        const attended = runStopTick(home, {}, { CLAUDE_CODE_SESSION_ATTENDED: '1' });
        fs.rmSync(home, { recursive: true, force: true });

        expect(unattended).not.toContain('[pacekeeper-keepalive]');
        expect(legacy).toContain('CronDelete');
        expect(legacy).not.toContain('run_in_background');
        expect(attended).toContain('run_in_background: true');
    });

    test('a live waiter registered for the session suppresses the directive', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
        fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper', 'waiters'), { recursive: true });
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
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        writePendingCheckpoint(path.join(home, 'proj'));
        // This test process stands in for the running waiter.
        fs.writeFileSync(path.join(home, '.cache', 'cc-pacekeeper', 'waiters', 'ka-wiring.json'),
            JSON.stringify({ pid: process.pid, startedAt: Date.now() }));

        const out = runStopTick(home);
        fs.rmSync(home, { recursive: true, force: true });

        expect(out).not.toContain('[pacekeeper-keepalive]');
    });

    test('a second Stop within interval_min emits nothing, even with no marker CronCreate in transcript', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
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
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        writePendingCheckpoint(path.join(home, 'proj'));

        const first = runStopTick(home);
        expect(first).toContain('[pacekeeper-keepalive]');

        const second = runStopTick(home);
        fs.rmSync(home, { recursive: true, force: true });

        expect(second).not.toContain('[pacekeeper-keepalive]');
    });

    test('no schedule directive on idle Stop when nothing is pending (require_pending wiring)', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
        fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.mkdirSync(path.join(home, 'proj'), { recursive: true });
        // Subscription usage cache: five_hour reading present, not on credits.
        fs.writeFileSync(
            path.join(home, '.cache', 'cc-pacekeeper', 'usage.json'),
            JSON.stringify({
                sessionUsage: 45,
                sessionResetAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
                weeklyUsage: 40,
                fetchedAt: Date.now()
            })
        );
        // Minimal transcript so the transcript_path branch runs (no pending keepalive).
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        // No writePendingCheckpoint(): the project dir has no .claude-checkpoints/
        // at all, so hasPendingWork is false and keepalive.require_pending
        // (default true) must suppress the directive.

        const out = runStopTick(home);
        fs.rmSync(home, { recursive: true, force: true });

        expect(out).not.toContain('[pacekeeper-keepalive]');
    });

    test('Stop does not re-arm after the give-up teardown (idleSince past max_idle_hours)', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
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
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        // Session state as the give-up path leaves it: idleSince far beyond
        // max_idle_hours (default 12h). The teardown turn's Stop must not
        // re-emit the schedule directive.
        const idleStart = Date.now() - 13 * 3600_000;
        fs.writeFileSync(
            path.join(home, '.cache', 'cc-pacekeeper', 'session-state.json'),
            JSON.stringify({
                'ka-wiring': {
                    sessionStartedAt: idleStart - 60_000,
                    lastEventAt: Date.now() - 60_000,
                    keepalive: { idleSince: idleStart }
                }
            })
        );

        const out = runStopTick(home);
        fs.rmSync(home, { recursive: true, force: true });

        expect(out).not.toContain('[pacekeeper-keepalive]');
    });

    test('a legacy keepalive cron in session_crons is deleted by id, and the waiter started', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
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
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        writePendingCheckpoint(path.join(home, 'proj'));

        const out = runStopTick(home, {
            session_crons: [{ id: 'cron-2', schedule: '13,43 * * * *', recurring: true, prompt: '[pacekeeper-keepalive] Keep the prompt cache warm.' }]
        });
        fs.rmSync(home, { recursive: true, force: true });

        expect(out).toContain('CronDelete');
        expect(out).toContain('cron-2');
        expect(out).toContain('run_in_background: true');
    });

    test('an empty session_crons array means no legacy cron: only the waiter directive', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ka-'));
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
        fs.writeFileSync(
            path.join(home, 't.jsonl'),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n'
        );
        writePendingCheckpoint(path.join(home, 'proj'));

        const out = runStopTick(home, { session_crons: [] });
        fs.rmSync(home, { recursive: true, force: true });

        expect(out).toContain('run_in_background: true');
        expect(out).not.toContain('CronDelete');
    });
});
