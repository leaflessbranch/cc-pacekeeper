import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { recordClear, takeClear } from '../clear-handoff';

let HOME = '';
const ORIGINAL_HOME = process.env.HOME;

beforeEach(() => {
    HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-clear-'));
    process.env.HOME = HOME;
});

afterEach(() => {
    process.env.HOME = ORIGINAL_HOME;
    fs.rmSync(HOME, { recursive: true, force: true });
});

describe('clear-handoff', () => {
    test('the record comes back for the same pid', () => {
        recordClear({ pid: '1', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '1', now: 2000 })?.sessionId).toBe('s1');
    });

    test('not for another pid', () => {
        recordClear({ pid: '1', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '2', now: 2000 })).toBeNull();
    });

    test('no pid, no hand-off: two sessions clearing in one project could swap checkpoints', () => {
        recordClear({ sessionId: 's1', at: 1000 });
        recordClear({ pid: '', sessionId: 's2', at: 1000 });
        expect(takeClear({ now: 2000 })).toBeNull();
        expect(takeClear({ pid: '', now: 2000 })).toBeNull();
        recordClear({ pid: '1', sessionId: 's3', at: 1000 });
        expect(takeClear({ now: 2000 })).toBeNull();
        expect(takeClear({ pid: '1', now: 2000 })?.sessionId).toBe('s3');
    });

    test('a record without a session id is never made', () => {
        recordClear({ pid: '1', sessionId: '', at: 1000 });
        expect(takeClear({ pid: '1', now: 2000 })).toBeNull();
    });

    test('not after 61 seconds', () => {
        recordClear({ pid: '1', sessionId: 's1', at: 0 });
        expect(takeClear({ pid: '1', now: 61_000 })).toBeNull();
    });

    test('only once, and the newest of several', () => {
        recordClear({ pid: '1', sessionId: 'old', at: 1000 });
        recordClear({ pid: '1', sessionId: 'new', at: 2000 });
        expect(takeClear({ pid: '1', now: 3000 })?.sessionId).toBe('new');
        expect(takeClear({ pid: '1', now: 3000 })?.sessionId).toBe('old');
        expect(takeClear({ pid: '1', now: 3000 })).toBeNull();
    });

    test('keeps the newest 20', () => {
        for (let i = 0; i < 25; i++) recordClear({ pid: String(i), sessionId: `s${i}`, at: 1000 + i });
        const stored = JSON.parse(fs.readFileSync(path.join(HOME, '.cache', 'cc-pacekeeper', 'clear-handoff.json'), 'utf8'));
        expect(stored).toHaveLength(20);
        expect(takeClear({ pid: '0', now: 2000 })).toBeNull();
        expect(takeClear({ pid: '24', now: 2000 })?.sessionId).toBe('s24');
    });

    test('a corrupt file reads as empty and is replaced on the next record', () => {
        const dir = path.join(HOME, '.cache', 'cc-pacekeeper');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'clear-handoff.json'), '{not json');
        expect(takeClear({ pid: '1', now: 1000 })).toBeNull();
        recordClear({ pid: '1', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '1', now: 2000 })?.sessionId).toBe('s1');
    });
});
