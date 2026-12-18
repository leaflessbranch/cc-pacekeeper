import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TICK = path.join(import.meta.dir, '..', 'tick.ts');

/**
 * Claude Code 2.1.345+ sends `context_window.context_window_size` to tool and
 * Stop hooks (observed live on 2.1.346), but not to UserPromptSubmit. The tick
 * remembers it per session and model, so the per-prompt ctx% uses the window
 * the harness actually runs — not the model table's guess.
 */
function sandbox(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-harness-win-'));
    fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    // 100k tokens of context on a model whose name hints at 1M.
    fs.writeFileSync(path.join(home, 't.jsonl'), JSON.stringify({
        type: 'assistant',
        message: { model: 'claude-opus-test [1M]', usage: { input_tokens: 100_000, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
    }) + '\n');
    return home;
}

function tick(home: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): string {
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
    delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    delete env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
    delete env.CLAUDE_PROJECT_DIR;
    delete env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    delete env.DISABLE_AUTO_COMPACT;
    delete env.DISABLE_COMPACT;
    delete env.CLAUDE_CODE_REMOTE;
    Object.assign(env, extraEnv);
    const res = spawnSync('bun', ['run', TICK], {
        input: JSON.stringify({ session_id: 'win-1', cwd: path.join(home, 'proj'), transcript_path: path.join(home, 't.jsonl'), ...payload }),
        env, encoding: 'utf8'
    });
    return res.stdout ?? '';
}

describe('harness-reported context window', () => {
    test('a tool hook stores the window; the next prompt measures ctx% against it', () => {
        const home = sandbox();
        try {
            tick(home, { hook_event_name: 'PreToolUse', tool_name: 'Read', model: 'claude-opus-test [1M]', context_window: { context_window_size: 200_000 } });
            const state = JSON.parse(fs.readFileSync(path.join(home, '.cache', 'cc-pacekeeper', 'session-state.json'), 'utf8'));
            expect(state['win-1'].harnessContextWindow).toEqual({ model: 'claude-opus-test [1M]', size: 200_000 });

            // 100k of a 200k window, not of the ~967k a 1M model would compact at.
            const out = tick(home, { hook_event_name: 'UserPromptSubmit', prompt: 'hello' });
            expect(out).toContain('ctx 50%');
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    test('a stored window for another model is ignored after a model switch', () => {
        const home = sandbox();
        try {
            fs.writeFileSync(path.join(home, '.cache', 'cc-pacekeeper', 'session-state.json'), JSON.stringify({
                'win-1': { sessionStartedAt: Date.now() - 60_000, lastEventAt: Date.now() - 60_000, harnessContextWindow: { model: 'claude-haiku-old', size: 200_000 } }
            }));
            const out = tick(home, { hook_event_name: 'UserPromptSubmit', prompt: 'hello' });
            expect(out).not.toContain('ctx 50%');
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });
});

/**
 * Claude Code 2.1.334+: `auto` on a native-1M model is a 400K window that
 * compacts at ~367K. A session read past 400K without compacting is on a
 * larger window; it is remembered as such until it compacts.
 */
describe('400K auto default and the remembered raise', () => {
    const MODEL = 'claude-opus-5-5';
    const usage = (tokens: number, model = MODEL): string => JSON.stringify({
        type: 'assistant', message: { model, usage: { input_tokens: tokens, output_tokens: 10 } }
    }) + '\n';
    const boundary = (post: number): string =>
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens: post } }) + '\n';
    const state = (home: string): Record<string, { autoWindowRaised?: string }> =>
        JSON.parse(fs.readFileSync(path.join(home, '.cache', 'cc-pacekeeper', 'session-state.json'), 'utf8'));
    const prompt = (home: string, env: Record<string, string> = {}): string =>
        tick(home, { hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, env);
    const toolHook = (home: string, model: string): string =>
        tick(home, { hook_event_name: 'PreToolUse', tool_name: 'Read', model, context_window: { context_window_size: 1_000_000 } });
    const withHome = (fn: (home: string, transcript: string) => void): void => {
        const home = sandbox();
        try { fn(home, path.join(home, 't.jsonl')); } finally { fs.rmSync(home, { recursive: true, force: true }); }
    };

    test('measures against ~367K, switches to ~967K past 400K, keeps that through a dip, and drops it on compaction', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(300_000));
            toolHook(home, MODEL);
            expect(prompt(home)).toContain('ctx 82%');            // 300K of 367K
            expect(state(home)['win-1']!.autoWindowRaised).toBeUndefined();

            fs.writeFileSync(transcript, usage(410_000));
            const raised = prompt(home);
            expect(raised).toContain('ctx 42%');                  // 410K of 967K
            expect(raised).toContain('Context passed 400K without compacting');
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);

            fs.writeFileSync(transcript, usage(390_000));         // shrank without a compaction
            const dipped = prompt(home);
            expect(dipped).toContain('ctx 40%');                  // still 967K
            expect(dipped).not.toContain('Context passed 400K');  // the note comes once per raise
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);

            // Same model spelling throughout, so only the compact start can clear the flag.
            fs.writeFileSync(transcript, usage(390_000) + boundary(30_000));
            tick(home, { hook_event_name: 'SessionStart', source: 'compact', model: MODEL, context_window: { context_window_size: 1_000_000 } });
            expect(state(home)['win-1']!.autoWindowRaised).toBeUndefined();
            fs.appendFileSync(transcript, usage(100_000));
            expect(prompt(home)).toContain('ctx 27%');            // 100K of 367K again
        });
    });

    // A Stop that carries context re-opens the turn: hold the note for the next tick that is not a Stop.
    test('the switch note waits out a Stop and is delivered once', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            const stop = tick(home, { hook_event_name: 'Stop', model: MODEL, context_window: { context_window_size: 1_000_000 } });
            expect(stop).not.toContain('Context passed 400K');
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
            const next = prompt(home);
            expect(next).toContain('Context passed 400K without compacting');
            expect(prompt(home)).not.toContain('Context passed 400K');
        });
    });

    test('the note only says an earlier critical notice no longer applies when one was sent', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            const first = toolHook(home, MODEL);
            expect(first).toContain('Context passed 400K without compacting');
            expect(first).not.toContain('no longer applies');
        });
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(340_000));
            expect(toolHook(home, MODEL)).toContain('Context window at critical');
            fs.writeFileSync(transcript, usage(410_000));
            expect(prompt(home)).toContain('critical notice sent earlier no longer applies');
        });
    });

    test('a synthetic resume row after a real reading changes nothing: same ctx, window and flag', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            toolHook(home, MODEL);
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
            fs.appendFileSync(transcript, usage(0, '<synthetic>'));
            expect(prompt(home)).toContain('ctx 42%');
            expect(prompt(home)).not.toContain('ctx 0%');
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
        });
    });

    test('a prompt that sees the compact boundary as the newest entry clears the flag without a compact start', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            toolHook(home, MODEL);
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
            fs.writeFileSync(transcript, usage(410_000) + boundary(30_000));
            expect(prompt(home)).toContain('ctx 8%');             // 30K of 367K, not of 967K
            expect(state(home)['win-1']!.autoWindowRaised).toBeUndefined();
        });
    });

    // Claude Code fires SessionStart(compact) before the boundary is flushed.
    test('a compact start clears the flag even before the boundary is in the transcript', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            toolHook(home, MODEL);
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
            tick(home, { hook_event_name: 'SessionStart', source: 'compact', model: MODEL, context_window: { context_window_size: 1_000_000 } });
            expect(state(home)['win-1']!.autoWindowRaised).toBeUndefined();
        });
    });

    test('the flag belongs to its model: another model on the 400K default is not carried to 967K', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            toolHook(home, MODEL);
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
            fs.writeFileSync(transcript, usage(300_000, 'claude-sonnet-5-5'));
            toolHook(home, 'claude-sonnet-5-5');
            expect(state(home)['win-1']!.autoWindowRaised).toBeUndefined();
            expect(prompt(home)).toContain('ctx 82%');
        });
    });

    test('one spelling of the model keeps the memory for another', () => {
        withHome((home, transcript) => {
            fs.writeFileSync(transcript, usage(410_000));
            toolHook(home, MODEL);
            fs.writeFileSync(transcript, usage(390_000));
            toolHook(home, `${MODEL}[1m]`);
            expect(state(home)['win-1']!.autoWindowRaised).toBe(MODEL);
        });
    });

    test('settings under CLAUDE_PROJECT_DIR are read, not only those under the hook cwd', () => {
        withHome((home, transcript) => {
            const other = path.join(home, 'other');
            fs.mkdirSync(path.join(other, '.claude'), { recursive: true });
            fs.writeFileSync(path.join(other, '.claude', 'settings.local.json'), JSON.stringify({ autoCompactWindow: '500k' }));
            fs.writeFileSync(transcript, usage(300_000));
            toolHook(home, MODEL);
            expect(prompt(home)).toContain('ctx 82%');                                    // no setting where the hook runs
            expect(prompt(home, { CLAUDE_PROJECT_DIR: other })).toContain('ctx 64%');     // 300K of 467K
        });
    });
});
