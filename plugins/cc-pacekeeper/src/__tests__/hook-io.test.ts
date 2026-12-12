import { describe, expect, test } from 'bun:test';
import { hookContextWindowSize, parseHookStdin } from '../hook-io';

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

describe('hookContextWindowSize', () => {
    // Shape observed live on Claude Code 2.1.346 (PreToolUse and Stop).
    test('reads context_window.context_window_size', () => {
        const stdin = parseHookStdin(JSON.stringify({ hook_event_name: 'Stop', model: 'claude-opus-5-5', context_window: { context_window_size: 1_000_000 } }));
        expect(stdin.model).toBe('claude-opus-5-5');
        expect(hookContextWindowSize(stdin)).toBe(1_000_000);
    });

    test('absent or malformed → undefined, and never fails the whole parse', () => {
        expect(hookContextWindowSize(parseHookStdin('{"hook_event_name":"UserPromptSubmit"}'))).toBeUndefined();
        const odd = parseHookStdin(JSON.stringify({ hook_event_name: 'Stop', context_window: { context_window_size: 'big' } }));
        expect(odd.hook_event_name).toBe('Stop');
        expect(hookContextWindowSize(odd)).toBeUndefined();
        expect(hookContextWindowSize(parseHookStdin(JSON.stringify({ context_window: { context_window_size: -5 } })))).toBeUndefined();
    });
});
