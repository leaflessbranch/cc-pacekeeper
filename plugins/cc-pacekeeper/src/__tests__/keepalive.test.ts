import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { KEEPALIVE_MARKER, keepaliveDirective, keepaliveStateFromCrons, onUsageCredits, scanKeepaliveState, scanLegacyKeepaliveCron } from '../keepalive';
import { DEFAULT_CONFIG } from '../config';
import type { Snapshot } from '../thresholds';

let TMP = '';
beforeEach(() => { TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-test-')); });
afterEach(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function transcript(entries: unknown[]): string {
    const p = path.join(TMP, 't.jsonl');
    fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    return p;
}

// CronCreate's input has NO id; the id comes back in the tool_result. We model
// both the assistant tool_use (with a tool_use id) and the user tool_result.
const cronCreate = (toolUseId: string, marker: boolean, ts: string): unknown => ({
    type: 'assistant', timestamp: ts,
    message: { content: [{ type: 'tool_use', id: toolUseId, name: 'CronCreate', input: { cron: '7 * * * *', recurring: false, prompt: (marker ? KEEPALIVE_MARKER + ' ' : '') + 'do a tiny turn' } }] }
});
const createResult = (toolUseId: string, jobId: string): unknown => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: `Scheduled job ${jobId}, fires at :07.` }] }
});
const cronDelete = (jobId: string, ts: string): unknown => ({
    type: 'assistant', timestamp: ts,
    message: { content: [{ type: 'tool_use', id: 'del-1', name: 'CronDelete', input: { id: jobId } }] }
});

describe('scanKeepaliveState', () => {
    test('finds newest marker CronCreate as pending, recovers job id from result', () => {
        const p = transcript([
            cronCreate('tu-1', true, '2026-07-04T10:00:00Z'),
            createResult('tu-1', 'abc12345')
        ]);
        const s = scanKeepaliveState(p);
        expect(s.hasPending).toBe(true);
        expect(s.pendingTaskId).toBe('abc12345');
    });

    test('pending true even when job id not recoverable', () => {
        const p = transcript([cronCreate('tu-1', true, '2026-07-04T10:00:00Z')]);
        const s = scanKeepaliveState(p);
        expect(s.hasPending).toBe(true);
        expect(s.pendingTaskId).toBeUndefined();
    });

    test('a later CronDelete of the recovered id clears pending', () => {
        const p = transcript([
            cronCreate('tu-1', true, '2026-07-04T10:00:00Z'),
            createResult('tu-1', 'abc12345'),
            cronDelete('abc12345', '2026-07-04T10:05:00Z')
        ]);
        expect(scanKeepaliveState(p).hasPending).toBe(false);
    });

    test('ignores non-marker CronCreate', () => {
        const p = transcript([cronCreate('tu-1', false, '2026-07-04T10:00:00Z')]);
        expect(scanKeepaliveState(p).hasPending).toBe(false);
    });

    test('missing transcript → not pending', () => {
        expect(scanKeepaliveState(path.join(TMP, 'nope.jsonl')).hasPending).toBe(false);
    });
});

function snapWith(readings: Snapshot['readings'], extra?: Snapshot['extraUsage']): Snapshot {
    return { readings, maxLevel: 'none', extraUsage: extra };
}

describe('scanLegacyKeepaliveCron', () => {
    test('only a recurring marker CronCreate is a legacy keepalive job', () => {
        const oneShot = transcript([cronCreate('tu-1', true, '2026-07-04T10:00:00Z'), createResult('tu-1', 'abc12345')]);
        expect(scanLegacyKeepaliveCron(oneShot).hasPending).toBe(false);
        const recurring = transcript([{
            type: 'assistant', timestamp: '2026-07-04T10:00:00Z',
            message: { content: [{ type: 'tool_use', id: 'tu-2', name: 'CronCreate', input: { cron: '13,43 * * * *', recurring: true, prompt: `${KEEPALIVE_MARKER} warm` } }] }
        }, createResult('tu-2', 'def67890')]);
        expect(scanLegacyKeepaliveCron(recurring)).toMatchObject({ hasPending: true, pendingTaskId: 'def67890' });
    });
});

describe('onUsageCredits', () => {
    test('true when extra enabled and a plan meter maxed', () => {
        const s = snapWith([{ meter: 'five_hour', percent: 100, level: 'critical' }], { enabled: true });
        expect(onUsageCredits(s)).toBe(true);
    });
    test('false when extra disabled', () => {
        const s = snapWith([{ meter: 'five_hour', percent: 100, level: 'critical' }], { enabled: false });
        expect(onUsageCredits(s)).toBe(false);
    });
    test('false when no meter maxed', () => {
        const s = snapWith([{ meter: 'five_hour', percent: 80, level: 'warn' }], { enabled: true });
        expect(onUsageCredits(s)).toBe(false);
    });
});

describe('keepaliveDirective', () => {
    const base = snapWith([{ meter: 'five_hour', percent: 40, level: 'none' }]);
    const waiter = { command: '"/plugin/bin/pacekeeper-idle-wait" --session s1', description: `${KEEPALIVE_MARKER} idle waiter` };
    const none = { hasPending: false };
    const args = (over: Record<string, unknown> = {}) => ({ cfg: DEFAULT_CONFIG, snap: base, waiterAlive: false, legacyCron: none, waiter, ...over });

    test('no waiter running → start-waiter directive with the exact command and description', () => {
        const d = keepaliveDirective(args()).directive!;
        expect(d).toContain('run_in_background: true');
        expect(d).toContain(waiter.command);
        expect(d).toContain(`description "${waiter.description}"`);
        expect(d.startsWith(KEEPALIVE_MARKER)).toBe(true);
        // Keepalive no longer schedules cron jobs.
        expect(d).not.toContain('CronCreate');
    });

    test('a live waiter → nothing', () => {
        expect(keepaliveDirective(args({ waiterAlive: true })).directive).toBeNull();
    });

    test('a legacy recurring cron is deleted, by id when known', () => {
        const d = keepaliveDirective(args({ waiterAlive: true, legacyCron: { hasPending: true, pendingTaskId: 'abc12345' } })).directive!;
        expect(d).toContain('CronDelete');
        expect(d).toContain('abc12345');
        expect(d).not.toContain('run_in_background');
    });

    test('a legacy cron is deleted even when keepalive itself is off', () => {
        const cfg = { ...DEFAULT_CONFIG, keepalive: { ...DEFAULT_CONFIG.keepalive, enabled: false } };
        const d = keepaliveDirective(args({ cfg, legacyCron: { hasPending: true } })).directive!;
        expect(d).toContain('CronList');
        expect(d).toContain('CronDelete');
        expect(d).not.toContain('run_in_background');
    });

    test('legacy cron and no waiter → both instructions', () => {
        const d = keepaliveDirective(args({ legacyCron: { hasPending: true, pendingTaskId: 'abc12345' } })).directive!;
        expect(d).toContain('CronDelete');
        expect(d).toContain('run_in_background: true');
    });

    test('require_pending suppresses the waiter when no work is pending', () => {
        const cfg = { ...DEFAULT_CONFIG, keepalive: { ...DEFAULT_CONFIG.keepalive, require_pending: true } };
        expect(keepaliveDirective(args({ cfg, hasPendingWork: false })).directive).toBeNull();
    });

    test('require_pending allows the waiter when work is pending or unknown', () => {
        const cfg = { ...DEFAULT_CONFIG, keepalive: { ...DEFAULT_CONFIG.keepalive, require_pending: true } };
        expect(keepaliveDirective(args({ cfg, hasPendingWork: true })).directive).not.toBeNull();
        expect(keepaliveDirective(args({ cfg })).directive).not.toBeNull();
    });

    test('disabled config → nothing', () => {
        const cfg = { ...DEFAULT_CONFIG, keepalive: { ...DEFAULT_CONFIG.keepalive, enabled: false } };
        expect(keepaliveDirective(args({ cfg })).directive).toBeNull();
    });

    test('a 5-minute or disabled prompt cache → no waiter (the cache expires long before a ping)', () => {
        expect(keepaliveDirective(args({ cacheTtl: '5m' })).directive).toBeNull();
        expect(keepaliveDirective(args({ cacheTtl: 'off' })).directive).toBeNull();
        expect(keepaliveDirective(args({ cacheTtl: '1h' })).directive).not.toBeNull();
        // A legacy cron is still deleted.
        expect(keepaliveDirective(args({ cacheTtl: '5m', legacyCron: { hasPending: true } })).directive).toContain('CronDelete');
    });

    test('on usage credits → nothing', () => {
        const credits = snapWith([{ meter: 'five_hour', percent: 100, level: 'critical' }], { enabled: true });
        expect(keepaliveDirective(args({ snap: credits })).directive).toBeNull();
    });
});

describe('keepaliveStateFromCrons', () => {
    test('null when the harness did not send session_crons (older Claude Code)', () => {
        expect(keepaliveStateFromCrons(undefined, KEEPALIVE_MARKER)).toBeNull();
    });

    test('pending with the job id when a cron prompt starts with the marker', () => {
        const crons = [
            { id: 'cron-9', schedule: '0 9 * * 1-5', recurring: true, prompt: 'check the build' },
            { id: 'cron-2', schedule: '13,43 * * * *', recurring: true, prompt: `${KEEPALIVE_MARKER} Keep the prompt cache warm.` }
        ];
        expect(keepaliveStateFromCrons(crons, KEEPALIVE_MARKER)).toEqual({ hasPending: true, pendingTaskId: 'cron-2' });
    });

    test('a one-shot marker cron (near-reset bridge) is not a legacy keepalive job', () => {
        const crons = [{ id: 'cron-3', schedule: '7 14 12 12 *', recurring: false, prompt: `${KEEPALIVE_MARKER} reset the block` }];
        expect(keepaliveStateFromCrons(crons, KEEPALIVE_MARKER)).toEqual({ hasPending: false });
    });

    test('not pending when no cron carries the marker at the start; malformed entries are skipped', () => {
        const crons = [{ bogus: 1 }, { id: 'x', prompt: `quoting ${KEEPALIVE_MARKER} mid-text does not count` }];
        expect(keepaliveStateFromCrons(crons, KEEPALIVE_MARKER)).toEqual({ hasPending: false });
        expect(keepaliveStateFromCrons([], KEEPALIVE_MARKER)).toEqual({ hasPending: false });
    });
});
