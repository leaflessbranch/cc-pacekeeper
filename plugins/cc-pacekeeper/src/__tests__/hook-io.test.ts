import { describe, expect, test } from 'bun:test';
import { emitAdditionalContext, hookContextWindowSize, parseHookStdin } from '../hook-io';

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

describe('emitAdditionalContext', () => {
    function emitted(text: string): string {
        const chunks: string[] = [];
        const original = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: string) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
        try { emitAdditionalContext('SessionStart', text); } finally { process.stdout.write = original; }
        return JSON.parse(chunks.join('')).hookSpecificOutput.additionalContext as string;
    }

    test('text over the limit is cut at a line break and marked, within the limit', () => {
        const ctx = emitted('x\n'.repeat(8000));
        expect(ctx.length).toBeLessThanOrEqual(9_950);
        expect(ctx.length).toBeGreaterThan(9_800);
        expect(ctx.endsWith('[pacekeeper: cut to fit the 10,000-character hook limit]')).toBe(true);
        expect(ctx).toContain('x\n[pacekeeper: cut');
    });

    test('one long line with no line break keeps its start, cut at a space', () => {
        const ctx = emitted('START ' + 'wordy '.repeat(5000));
        expect(ctx.length).toBeLessThanOrEqual(9_950);
        expect(ctx.startsWith('START wordy')).toBe(true);
        expect(ctx.endsWith('[pacekeeper: cut to fit the 10,000-character hook limit]')).toBe(true);
        expect(ctx).toContain('wordy\n[pacekeeper');
    });

    test('text with an early line break but a long second line keeps most of it', () => {
        const ctx = emitted('head\n' + 'word '.repeat(5000));
        expect(ctx.length).toBeGreaterThan(9_000);
    });

    test('text with no break at all is cut hard', () => {
        const ctx = emitted('z'.repeat(20_000));
        expect(ctx.length).toBeLessThanOrEqual(9_950);
        expect(ctx.startsWith('zzzz')).toBe(true);
    });

    test('text up to 9,950 characters, which fits the limit, is written unchanged', () => {
        for (const n of [9_000, 9_501, 9_950]) {
            const text = 'y'.repeat(n);
            expect(emitted(text)).toBe(text);
        }
        expect(emitted('y'.repeat(9_951)).length).toBeLessThanOrEqual(9_950);
        expect(emitted('y'.repeat(9_951))).toContain('[pacekeeper: cut');
    });
});
