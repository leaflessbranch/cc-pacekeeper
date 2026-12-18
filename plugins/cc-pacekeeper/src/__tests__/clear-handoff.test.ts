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
        recordClear({ pid: '1', cwd: '/a', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '1', cwd: '/elsewhere', now: 2000 })?.sessionId).toBe('s1');
    });

    test('not for another pid when both have one', () => {
        recordClear({ pid: '1', cwd: '/a', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '2', cwd: '/a', now: 2000 })).toBeNull();
    });

    test('by cwd when the record has no pid, or the query has none', () => {
        recordClear({ cwd: '/a', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '2', cwd: '/b', now: 2000 })).toBeNull();
        expect(takeClear({ pid: '2', cwd: '/a', now: 2000 })?.sessionId).toBe('s1');
        recordClear({ pid: '1', cwd: '/a', sessionId: 's2', at: 1000 });
        expect(takeClear({ cwd: '/a', now: 2000 })?.sessionId).toBe('s2');
    });

    test('not after 61 seconds', () => {
        recordClear({ pid: '1', cwd: '/a', sessionId: 's1', at: 0 });
        expect(takeClear({ pid: '1', cwd: '/a', now: 61_000 })).toBeNull();
    });

    test('only once, and the newest of several', () => {
        recordClear({ pid: '1', cwd: '/a', sessionId: 'old', at: 1000 });
        recordClear({ pid: '1', cwd: '/a', sessionId: 'new', at: 2000 });
        expect(takeClear({ pid: '1', cwd: '/a', now: 3000 })?.sessionId).toBe('new');
        expect(takeClear({ pid: '1', cwd: '/a', now: 3000 })?.sessionId).toBe('old');
        expect(takeClear({ pid: '1', cwd: '/a', now: 3000 })).toBeNull();
    });

    test('keeps the newest 20', () => {
        for (let i = 0; i < 25; i++) recordClear({ pid: String(i), cwd: '/a', sessionId: `s${i}`, at: 1000 + i });
        const stored = JSON.parse(fs.readFileSync(path.join(HOME, '.cache', 'cc-pacekeeper', 'clear-handoff.json'), 'utf8'));
        expect(stored).toHaveLength(20);
        expect(takeClear({ pid: '0', cwd: '/a', now: 2000 })).toBeNull();
        expect(takeClear({ pid: '24', cwd: '/a', now: 2000 })?.sessionId).toBe('s24');
    });

    test('a corrupt file reads as empty and is replaced on the next record', () => {
        const dir = path.join(HOME, '.cache', 'cc-pacekeeper');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'clear-handoff.json'), '{not json');
        expect(takeClear({ pid: '1', cwd: '/a', now: 1000 })).toBeNull();
        recordClear({ pid: '1', cwd: '/a', sessionId: 's1', at: 1000 });
        expect(takeClear({ pid: '1', cwd: '/a', now: 2000 })?.sessionId).toBe('s1');
    });
});
