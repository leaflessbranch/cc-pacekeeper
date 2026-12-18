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

function tick(home: string, payload: Record<string, unknown>): string {
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
    delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    delete env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
    delete env.CLAUDE_PROJECT_DIR;
    delete env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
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
