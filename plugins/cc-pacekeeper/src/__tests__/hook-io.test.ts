import { describe, expect, test } from 'bun:test';
import { parseHookStdin } from '../hook-io';

describe('parseHookStdin', () => {
    test('empty and malformed input parse to {}', () => {
        expect(parseHookStdin('')).toEqual({});
        expect(parseHookStdin('   ')).toEqual({});
        expect(parseHookStdin('{not json')).toEqual({});
    });

    test('carries session_crons through untyped, so a malformed entry cannot sink the whole tick', () => {
        const parsed = parseHookStdin(JSON.stringify({
            hook_event_name: 'Stop',
            session_id: 's1',
            session_crons: [
                { id: 'cron-1', schedule: '13,43 * * * *', recurring: true, prompt: '[pacekeeper-keepalive] Keep the prompt cache warm.' },
                { bogus: true }
            ]
        }));
        expect(parsed.hook_event_name).toBe('Stop');
        expect(parsed.session_id).toBe('s1');
        expect(Array.isArray(parsed.session_crons)).toBe(true);
        expect(parsed.session_crons).toHaveLength(2);
    });
});
