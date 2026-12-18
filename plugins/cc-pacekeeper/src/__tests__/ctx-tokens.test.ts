import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
    AUTO_400K_COMPACT_TOKENS, autoCompactWindow, canonicalModelId, contextPercent, exceeds400kAuto,
    isNative1MModel, ONE_M_AUTOCOMPACT_TOKENS, parsePctOverride, parseWindowEnv, parseWindowSetting,
    readAutoCompactEnabled, readContextTokens, readMostRecentModel, readWindowSetting,
    resolveAutoCompactWindow, resolveSessionWindow, windowSettingsByScope
} from '../ctx-tokens';

/** The ctx% denominator for a model (what the hooks divide by), without a session. */
const usableWindow = (model?: string, configOverride?: number, harnessWindow?: number, opts: { raised?: boolean; projectDir?: string } = {}): number =>
    resolveAutoCompactWindow(model, configOverride, harnessWindow, opts).tokens;

let TRANSCRIPT: string;

beforeEach(() => {
    TRANSCRIPT = path.join(os.tmpdir(), `cc-pacekeeper-ctx-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
});

afterEach(() => {
    try { fs.unlinkSync(TRANSCRIPT); } catch { /* ignore */ }
});

describe('readContextTokens', () => {
    // On resume Claude Code writes an assistant row with model "<synthetic>",
    // "No response requested." and all-zero usage: not a reading.
    test('a synthetic "No response requested." row does not replace the last real reading or model', () => {
        const real = { type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 350_000, output_tokens: 10 } } };
        const synthetic = { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } };
        fs.writeFileSync(TRANSCRIPT, [real, synthetic].map(l => JSON.stringify(l)).join('\n') + '\n');
        expect(readContextTokens(TRANSCRIPT)?.contextLength).toBe(350_000);
        expect(readContextTokens(TRANSCRIPT)?.model).toBe('claude-opus-5-5');
        expect(readMostRecentModel(TRANSCRIPT)).toBe('claude-opus-5-5');
        fs.writeFileSync(TRANSCRIPT, JSON.stringify(synthetic) + '\n');
        expect(readContextTokens(TRANSCRIPT)).toBeNull();
        expect(readMostRecentModel(TRANSCRIPT)).toBeNull();
    });

    test('returns null when file missing', () => {
        expect(readContextTokens('/nonexistent/file.jsonl')).toBeNull();
    });

    test('returns null when no usage records', () => {
        fs.writeFileSync(TRANSCRIPT, JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n');
        expect(readContextTokens(TRANSCRIPT)).toBeNull();
    });

    test('picks up the most recent assistant.message.usage', () => {
        const lines = [
            { type: 'user', message: { content: 'q' } },
            { type: 'assistant', message: { usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 5, cache_read_input_tokens: 50 } } },
            { type: 'user', message: { content: 'q2' } },
            { type: 'assistant', message: { usage: { input_tokens: 200, output_tokens: 30, cache_creation_input_tokens: 10, cache_read_input_tokens: 100 } } }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        const tokens = readContextTokens(TRANSCRIPT)!;
        // Most recent: input 200 + creation 10 + read 100 = 310 context
        expect(tokens.contextLength).toBe(310);
        expect(tokens.inputTotal).toBe(200);
        expect(tokens.outputTotal).toBe(30);
        expect(tokens.cached).toBe(110);
    });

    test('handles missing optional fields gracefully', () => {
        fs.writeFileSync(TRANSCRIPT, JSON.stringify({
            type: 'assistant',
            message: { usage: { input_tokens: 42 } }
        }) + '\n');
        const tokens = readContextTokens(TRANSCRIPT)!;
        expect(tokens.inputTotal).toBe(42);
        expect(tokens.cached).toBe(0);
        expect(tokens.contextLength).toBe(42);
    });

    test('skips malformed JSON lines', () => {
        const content = [
            'not json at all',
            JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 99 } } })
        ].join('\n') + '\n';
        fs.writeFileSync(TRANSCRIPT, content);
        const tokens = readContextTokens(TRANSCRIPT)!;
        expect(tokens.inputTotal).toBe(99);
        expect(tokens.fromCompactBoundary).toBeUndefined();
    });

    test('after a compact_boundary with no assistant turn since, reports the boundary postTokens', () => {
        const lines = [
            { type: 'assistant', message: { usage: { input_tokens: 32, cache_read_input_tokens: 830_000 } } },
            { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 830_263, postTokens: 21_531 } },
            { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued…' } }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        const t = readContextTokens(TRANSCRIPT)!;
        expect(t.contextLength).toBe(21_531);
        expect(t.model).toBeUndefined();
        expect(t.fromCompactBoundary).toBe(true);
    });

    test('an assistant turn after the boundary takes over from postTokens', () => {
        const lines = [
            { type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens: 21_531 } },
            { type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 41_461, cache_read_input_tokens: 36_458 } } }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        expect(readContextTokens(TRANSCRIPT)!.contextLength).toBe(2 + 41_461 + 36_458);
    });

    test('a boundary without postTokens yields null rather than the stale pre-compaction size', () => {
        const lines = [
            { type: 'assistant', message: { usage: { input_tokens: 830_000 } } },
            { type: 'system', subtype: 'compact_boundary' }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        expect(readContextTokens(TRANSCRIPT)).toBeNull();
    });

    test('a sidechain boundary is ignored', () => {
        const lines = [
            { type: 'assistant', message: { usage: { input_tokens: 500 } } },
            { type: 'system', subtype: 'compact_boundary', isSidechain: true, compactMetadata: { postTokens: 1 } }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        expect(readContextTokens(TRANSCRIPT)!.contextLength).toBe(500);
    });
});

describe('readContextTokens — model extraction', () => {
    test('returns the model id from the most recent assistant turn', () => {
        const lines = [
            { type: 'assistant', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 50 } } },
            { type: 'user', message: { content: 'q' } },
            { type: 'assistant', message: { model: 'claude-opus-4-7', usage: { input_tokens: 100 } } }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        const tokens = readContextTokens(TRANSCRIPT)!;
        expect(tokens.model).toBe('claude-opus-4-7');
    });

    test('model is undefined when transcript records omit it', () => {
        fs.writeFileSync(TRANSCRIPT, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1 } } }) + '\n');
        const tokens = readContextTokens(TRANSCRIPT)!;
        expect(tokens.model).toBeUndefined();
    });
});

describe('readMostRecentModel', () => {
    test('returns null when no assistant turn', () => {
        fs.writeFileSync(TRANSCRIPT, JSON.stringify({ type: 'user', message: { content: 'q' } }) + '\n');
        expect(readMostRecentModel(TRANSCRIPT)).toBeNull();
    });

    test('returns the most recent model id, even without usage', () => {
        const lines = [
            { type: 'assistant', message: { model: 'claude-sonnet-4-6' } },
            { type: 'user', message: { content: 'q' } },
            { type: 'assistant', message: { model: 'claude-opus-4-7' } }
        ];
        fs.writeFileSync(TRANSCRIPT, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        expect(readMostRecentModel(TRANSCRIPT)).toBe('claude-opus-4-7');
    });

    test('returns null when file missing', () => {
        expect(readMostRecentModel('/nonexistent/file.jsonl')).toBeNull();
    });

    test('sidechain assistant rows are skipped — main-thread usage wins', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ctx-'));
        const tp = path.join(tmp, 't.jsonl');
        const mainRow = JSON.stringify({
            type: 'assistant',
            message: { model: 'claude-fable-5', usage: { input_tokens: 100, cache_read_input_tokens: 900 } }
        });
        const sidechainRow = JSON.stringify({
            type: 'assistant', isSidechain: true,
            message: { model: 'claude-haiku-4-5', usage: { input_tokens: 5 } }
        });
        fs.writeFileSync(tp, mainRow + '\n' + sidechainRow + '\n');
        const r = readContextTokens(tp);
        expect(r?.contextLength).toBe(1000);
        expect(r?.model).toBe('claude-fable-5');
        expect(readMostRecentModel(tp)).toBe('claude-fable-5');
        fs.rmSync(tmp, { recursive: true, force: true });
    });
});

/**
 * Keep the window tests off the developer's own env and settings files:
 * CLAUDE_CONFIG_DIR is an empty temp dir and CLAUDE_PROJECT_DIR is
 * `<that dir>/project`. Returns a getter for the config dir.
 */
function isolateAutoCompactEnv(): () => string {
    const keys = ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_DISABLE_1M_CONTEXT',
        'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR'];
    let dir: string;
    let prev: Record<string, string | undefined>;
    beforeEach(() => {
        prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
        for (const k of keys) delete process.env[k];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ctx-env-'));
        process.env.CLAUDE_CONFIG_DIR = dir;
        process.env.CLAUDE_PROJECT_DIR = path.join(dir, 'project');
    });
    afterEach(() => {
        for (const k of keys) {
            if (prev[k] === undefined) delete process.env[k];
            else process.env[k] = prev[k];
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return () => dir;
}

describe('the ctx% denominator for a model', () => {
    isolateAutoCompactEnv();

    // The denominator is Claude Code's auto-compact point, not 80% of the window.
    test('falls back to the full 200k window when nothing is known', () => {
        expect(usableWindow(undefined, 200_000)).toBe(200_000);
    });

    test('a 1M window from a display-name hint on a non-native-1M id compacts at ~967k', () => {
        expect(usableWindow('claude-opus-4-6 [1M]', 200_000)).toBe(ONE_M_AUTOCOMPACT_TOKENS);
    });

    // Claude Code 2.1.334+: `auto` on a native-1M model is a 400K window
    // that compacts at ~367K (docs, model-config).
    test('a native-1M model on auto compacts at ~367k', () => {
        expect(usableWindow('claude-opus-4-7 [1M]', 200_000)).toBe(AUTO_400K_COMPACT_TOKENS);
        expect(usableWindow('claude-opus-5-5', 200_000, 1_000_000)).toBe(AUTO_400K_COMPACT_TOKENS);
    });

    test('a session already seen past 400K uncompacted keeps the ~967k point', () => {
        expect(usableWindow('claude-opus-5-5', 200_000, 1_000_000, { raised: true })).toBe(ONE_M_AUTOCOMPACT_TOKENS);
    });

    test('honors a non-default config override as the window itself', () => {
        expect(usableWindow(undefined, 300_000)).toBe(300_000);
    });

    test('ignores a config override equal to the historical default (200k)', () => {
        expect(usableWindow('claude-opus [1M]', 200_000)).toBe(ONE_M_AUTOCOMPACT_TOKENS);
    });

    // Docs, model-config: with this set, models with a native 1M window are
    // held at — and compact at — the 200K boundary.
    test('CLAUDE_CODE_DISABLE_1M_CONTEXT=1 holds a 1M model at the 200k boundary', () => {
        const prev = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
        process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
        try {
            expect(usableWindow('claude-haiku-5-5', 200_000)).toBe(167_000);   // seen live: 165.2K to 167.4K
        } finally {
            if (prev === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
            else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = prev;
        }
    });

    // Claude Code 2.1.345+ reports the session's real window to tool/Stop
    // hooks (context_window.context_window_size). It knows what pacekeeper
    // cannot: no 1M entitlement, Bedrock/Vertex at 200K.
    test('a harness-reported window beats the model hint', () => {
        expect(usableWindow('claude-opus [1M]', 200_000, 200_000)).toBe(200_000);
        // A native-1M model the hook reports at 200K (no 1M entitlement): treated like
        // CLAUDE_CODE_DISABLE_1M_CONTEXT=1. Assumed, not documented or tested live.
        expect(usableWindow('claude-opus-5-5', 200_000, 200_000)).toBe(167_000);
        expect(usableWindow('claude-sonnet-x', 200_000, 1_000_000)).toBe(ONE_M_AUTOCOMPACT_TOKENS);
    });

    test('an explicit config override still beats the harness-reported window', () => {
        expect(usableWindow('claude-opus [1M]', 300_000, 1_000_000)).toBe(300_000);
    });

    test('CLAUDE_CODE_AUTO_COMPACT_WINDOW in the environment wins', () => {
        const prev = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
        process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '500000';
        try {
            expect(usableWindow('claude-opus [1M]', 200_000)).toBe(467_000);
        } finally {
            if (prev === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
            else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prev;
        }
    });
});

describe('autoCompactWindow', () => {
    isolateAutoCompactEnv();

    test('model default: 1M windows compact at 967k, smaller windows at the window', () => {
        expect(autoCompactWindow(1_000_000, {}, null)).toEqual({ tokens: 967_000, source: 'model-default' });
        expect(autoCompactWindow(200_000, {}, null)).toEqual({ tokens: 200_000, source: 'model-default' });
        // model-config § Default auto-compact thresholds: Sonnet 4.6 and Opus 4.6 without
        // extended context, and native-1M models held at 200K, compact at "the 200K boundary".
        // Seen live on 2.1.352: sonnet-4-6 165.7K to 169.6K, haiku-4-5 (full window) 198K to 202K.
        for (const m of ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-5-5', 'claude-opus-4-7']) {
            expect(autoCompactWindow(200_000, {}, null, { model: m })).toEqual({ tokens: 167_000, source: 'model-default' });
        }
        for (const m of ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']) {
            expect(autoCompactWindow(200_000, {}, null, { model: m })).toEqual({ tokens: 200_000, source: 'model-default' });
        }
        // auto-compaction off: a session runs to its limit
        expect(autoCompactWindow(200_000, {}, null, { model: 'claude-sonnet-4-6', autoCompact: false }))
            .toEqual({ tokens: 200_000, source: 'model-default' });
    });

    // A window set explicitly compacts 33K below it, like the two documented points (400K -> ~367K, 1M -> ~967K). Assumed for other sizes.
    test('env overrides settings, settings override the model default; each compacts 33K below the window', () => {
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' }, 300_000))
            .toEqual({ tokens: 367_000, source: 'env' });
        expect(autoCompactWindow(1_000_000, {}, 300_000)).toEqual({ tokens: 267_000, source: 'settings' });
        expect(autoCompactWindow(1_000_000, {}, 1_000_000)).toEqual({ tokens: 967_000, source: 'settings' });
        expect(autoCompactWindow(200_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' }, null))
            .toEqual({ tokens: 167_000, source: 'env' });
    });

    // Docs, model-config § Values and warnings: an unusable value is ignored.
    test('an env value that is not a size is ignored', () => {
        for (const raw of ['lots', '200kb', '1,000,000', '1e6', '0', '']) {
            expect(parseWindowEnv(raw)).toBeNull();
            expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: raw }, null).source).toBe('model-default');
        }
    });

    // Since Claude Code 2.1.304 the env var takes k/M suffixes, while a plain
    // number is tokens (docs, model-config § Values and warnings: "200 means
    // 200 tokens, which is then raised to the 100K minimum").
    test('the env var takes k and M suffixes; a plain number is tokens', () => {
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k' }, null))
            .toEqual({ tokens: 467_000, source: 'env' });
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1M' }, null))
            .toEqual({ tokens: 967_000, source: 'env' });
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200' }, null))
            .toEqual({ tokens: 67_000, source: 'env' });
        expect(parseWindowEnv('0.5M')).toBe(500_000);
        expect(parseWindowEnv(' 1m ')).toBe(1_000_000);
    });

    // Docs, env-vars: a percentage (1-100) of the window; "higher ones stop at
    // its default threshold"; on native-1M models "it makes the default window 1M".
    // The percentage is of the window minus 20K (inferred from live runs on 2.1.352, not
    // documented): 200K at 50% compacted at 88.3K to 90.0K, 100K at 60% at 47.1K to 48.8K,
    // a native-1M default at 10% at 97.5K to 99.7K. It does nothing for a session that
    // compacts at the model's full limit (haiku-4-5 on defaults passed 122K at 50%).
    test('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE moves the point earlier and makes the native-1M default 1M', () => {
        const pct = (n: string) => ({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: n });
        expect(autoCompactWindow(1_000_000, pct('50'), null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 490_000, source: 'model-default' });
        expect(autoCompactWindow(1_000_000, pct('10'), null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 98_000, source: 'model-default' });
        expect(autoCompactWindow(200_000, pct('50'), 200_000)).toEqual({ tokens: 90_000, source: 'settings' });
        expect(autoCompactWindow(1_000_000, pct('60'), 100_000)).toEqual({ tokens: 48_000, source: 'settings' });
        expect(autoCompactWindow(1_000_000, pct('99'), null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 967_000, source: 'model-default' });
        expect(autoCompactWindow(1_000_000, pct('50'), 400_000, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 190_000, source: 'settings' });
        // a session that compacts at its full limit ignores it; one that compacts early does not
        expect(autoCompactWindow(200_000, pct('50'), null, { model: 'claude-haiku-4-5' })).toEqual({ tokens: 200_000, source: 'model-default' });
        expect(autoCompactWindow(200_000, pct('80'), null, { model: 'claude-sonnet-4-6' })).toEqual({ tokens: 144_000, source: 'model-default' });
        // not a percentage, or auto-compaction off: no effect
        expect(autoCompactWindow(1_000_000, pct('0'), null, { model: 'claude-opus-5-5' }).source).toBe('auto-400k');
        expect(autoCompactWindow(1_000_000, pct('150'), null, { model: 'claude-opus-5-5' }).source).toBe('auto-400k');
        expect(autoCompactWindow(1_000_000, pct('50'), null, { model: 'claude-opus-5-5', autoCompact: false }))
            .toEqual({ tokens: 967_000, source: 'model-default' });
        expect(parsePctOverride('85')).toBe(85);
        expect(parsePctOverride('abc')).toBeNull();
        expect(parsePctOverride(undefined)).toBeNull();
    });

    test('env and settings values clamp to [100K, 1M] before the window cap', () => {
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' }, null))
            .toEqual({ tokens: 67_000, source: 'env' });
        expect(autoCompactWindow(1_000_000, {}, 50_000)).toEqual({ tokens: 67_000, source: 'settings' });
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2000000' }, null))
            .toEqual({ tokens: 967_000, source: 'env' });
        expect(autoCompactWindow(200_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2000000' }, null))
            .toEqual({ tokens: 167_000, source: 'env' });
    });
});

describe('parseWindowSetting', () => {
    test('accepts the forms /autocompact accepts', () => {
        expect(parseWindowSetting(200000)).toBe(200_000);
        expect(parseWindowSetting('200000')).toBe(200_000);
        expect(parseWindowSetting('500k')).toBe(500_000);
        expect(parseWindowSetting('1M')).toBe(1_000_000);
        expect(parseWindowSetting('200')).toBe(200_000);   // bare 100..1000 = thousands
        expect(parseWindowSetting('')).toBeNull();
        expect(parseWindowSetting('abc')).toBeNull();
        expect(parseWindowSetting(-5)).toBeNull();
        expect(parseWindowSetting(undefined)).toBeNull();
    });
});

// Docs, settings § Settings precedence (project local > project > user) and
// settings-reference § modelSettings / § autoCompactWindow.
describe('readWindowSetting: settings files', () => {
    const configDir = isolateAutoCompactEnv();
    const write = (file: string, obj: unknown): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
    };
    const user = () => path.join(configDir(), 'settings.json');
    const project = () => path.join(configDir(), 'project', '.claude', 'settings.json');
    const local = () => path.join(configDir(), 'project', '.claude', 'settings.local.json');

    test('no file sets a window: null', () => {
        expect(readWindowSetting('claude-opus-5-5')).toBeNull();
        write(user(), '{not json');
        expect(readWindowSetting('claude-opus-5-5')).toBeNull();
        expect(windowSettingsByScope()).toEqual([]);
    });

    test('in one file the model entry beats the top-level key, "auto" included, in any form of the id', () => {
        write(user(), { autoCompactWindow: 300000, modelSettings: {
            'claude-opus-5-5': { autoCompactWindow: 1000000 },
            'claude-fable-5-2': { autoCompactWindow: 'auto' },
            'claude-haiku-5-5': { effortLevel: 'high' }
        } });
        expect(readWindowSetting('claude-opus-5-5[1m]')).toEqual({ window: 1_000_000, file: user(), perModel: true });
        expect(readWindowSetting('claude-fable-5-2')?.window).toBe('auto');
        expect(readWindowSetting('claude-haiku-5-5')).toEqual({ window: 300_000, file: user(), perModel: false });
        expect(readWindowSetting(undefined)?.window).toBe(300_000);
    });

    test('across files the highest one that sets either decides: local, then project, then user', () => {
        write(user(), { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 1000000 } } });
        expect(readWindowSetting('claude-opus-5-5')?.file).toBe(user());
        write(project(), { autoCompactWindow: 500000 });
        expect(readWindowSetting('claude-opus-5-5')).toEqual({ window: 500_000, file: project(), perModel: false });
        write(local(), { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 'auto' } } });
        expect(readWindowSetting('claude-opus-5-5')).toEqual({ window: 'auto', file: local(), perModel: true });
        // the local file says nothing about this model, so the project file decides
        expect(readWindowSetting('claude-sonnet-5-5')?.file).toBe(project());
        expect(windowSettingsByScope().map(s => s.file)).toEqual([local(), project(), user()]);
    });

    // End to end: the settings file, not just the reader, moves the denominator.
    test('resolveUsableContextWindow follows the settings files', () => {
        write(user(), { autoCompactWindow: '300k', modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 1000000 }, 'claude-fable-5-2': { autoCompactWindow: 'auto' } } });
        expect(usableWindow('claude-opus [1M]', 200_000)).toBe(267_000);
        expect(usableWindow('claude-opus-5-5[1m]', 200_000, 1_000_000)).toBe(ONE_M_AUTOCOMPACT_TOKENS);
        expect(usableWindow('claude-fable-5-2', 200_000, 1_000_000)).toBe(AUTO_400K_COMPACT_TOKENS);
        write(project(), { modelSettings: { 'claude-fable-5-2': { autoCompactWindow: 500000 } } });
        expect(usableWindow('claude-fable-5-2', 200_000, 1_000_000)).toBe(467_000);
        // an explicit projectDir beats CLAUDE_PROJECT_DIR
        expect(usableWindow('claude-fable-5-2', 200_000, 1_000_000, { projectDir: path.join(configDir(), 'elsewhere') })).toBe(AUTO_400K_COMPACT_TOKENS);
    });
});

describe('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE in a cloud session', () => {
    isolateAutoCompactEnv();
    // env-vars: "On native 1M models outside cloud sessions, it makes the default window 1M."
    test('CLAUDE_CODE_REMOTE keeps the 400K default window, with the percentage applied to it', () => {
        const env = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50', CLAUDE_CODE_REMOTE: 'true' };
        expect(autoCompactWindow(1_000_000, env, null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 190_000, source: 'auto-400k' });
        expect(autoCompactWindow(1_000_000, { ...env, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '99' }, null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 367_000, source: 'auto-400k' });
        expect(autoCompactWindow(1_000_000, env, null, { model: 'claude-opus-5-5', raised: true }))
            .toEqual({ tokens: 490_000, source: 'auto-raised' });
        // not remote: the override makes the default window 1M
        expect(autoCompactWindow(1_000_000, { ...env, CLAUDE_CODE_REMOTE: '' }, null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 490_000, source: 'model-default' });
    });
});

// settings § "Where Claude Code keeps the local file": at the repository root
// since 2.1.211, and a linked worktree uses the main checkout's root.
describe('settings.local.json at the repository root', () => {
    const configDir = isolateAutoCompactEnv();
    const write = (file: string, obj: unknown): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(obj));
    };

    test('a session started in a subdirectory reads the root file; the starting-dir file still counts, below it', () => {
        const root = path.join(configDir(), 'repo');
        fs.mkdirSync(path.join(root, '.git'), { recursive: true });
        const sub = path.join(root, 'packages', 'app');
        fs.mkdirSync(sub, { recursive: true });
        write(path.join(root, '.claude', 'settings.local.json'), { autoCompactWindow: '500k' });
        expect(readWindowSetting('claude-opus-5-5', sub)?.file).toBe(path.join(root, '.claude', 'settings.local.json'));
        write(path.join(sub, '.claude', 'settings.local.json'), { autoCompactWindow: '300k' });
        expect(readWindowSetting('claude-opus-5-5', sub)?.window).toBe(500_000);   // the root file wins
        fs.rmSync(path.join(root, '.claude'), { recursive: true });
        expect(readWindowSetting('claude-opus-5-5', sub)?.window).toBe(300_000);
    });

    test('a linked worktree uses the main checkout root', () => {
        const main = path.join(configDir(), 'main');
        const wt = path.join(configDir(), 'wt');
        fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), { recursive: true });
        fs.mkdirSync(wt, { recursive: true });
        fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
        write(path.join(main, '.claude', 'settings.local.json'), { autoCompactWindow: '500k' });
        expect(readWindowSetting('claude-opus-5-5', wt)?.window).toBe(500_000);
    });

    // The docs keep the file with .claude/settings.json when the repository root is the home
    // directory. os.homedir() is fixed at process start under bun, so ask a child with HOME set.
    test('a repository rooted at the home directory does not contribute a root file', () => {
        const home = path.join(configDir(), 'home');
        const sub = path.join(home, 'work');
        fs.mkdirSync(path.join(home, '.git'), { recursive: true });
        fs.mkdirSync(sub, { recursive: true });
        write(path.join(home, '.claude', 'settings.local.json'), { autoCompactWindow: '500k' });
        const ask = (): string => spawnSync('bun', ['-e',
            `import { repoRootFor } from ${JSON.stringify(path.join(import.meta.dir, '..', 'cache-ttl'))};\nconsole.log(String(repoRootFor(${JSON.stringify(sub)})));`
        ], { env: { ...process.env, HOME: home }, encoding: 'utf8' }).stdout.trim();
        expect(ask()).toBe('undefined');
        fs.mkdirSync(path.join(sub, '.git'));
        expect(ask()).toBe(sub);   // a repository below home still counts
    });

    test('no repository: only the starting directory', () => {
        const dir = path.join(configDir(), 'plain', 'deep');
        fs.mkdirSync(dir, { recursive: true });
        write(path.join(configDir(), 'plain', '.claude', 'settings.local.json'), { autoCompactWindow: '500k' });
        expect(readWindowSetting('claude-opus-5-5', dir)).toBeNull();
    });
});

describe('readAutoCompactEnabled', () => {
    const configDir = isolateAutoCompactEnv();
    const write = (file: string, obj: unknown): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
    };

    test('defaults to true; DISABLE_AUTO_COMPACT or DISABLE_COMPACT turn it off in the documented spellings', () => {
        expect(readAutoCompactEnabled()).toBe(true);
        for (const v of ['1', 'true', 'TRUE', 'yes', 'On']) {
            process.env.DISABLE_AUTO_COMPACT = v;
            expect(readAutoCompactEnabled()).toBe(false);
        }
        for (const v of ['0', 'false', 'no', 'off', '', 'maybe']) {
            process.env.DISABLE_AUTO_COMPACT = v;
            expect(readAutoCompactEnabled()).toBe(true);
        }
        delete process.env.DISABLE_AUTO_COMPACT;
        // DISABLE_COMPACT disables all compaction, the automatic kind included
        process.env.DISABLE_COMPACT = '1';
        try {
            expect(readAutoCompactEnabled()).toBe(false);
        } finally {
            delete process.env.DISABLE_COMPACT;
        }
    });

    test('honors autoCompactEnabled in the user settings.json, true on anything unreadable', () => {
        const settings = path.join(configDir(), 'settings.json');
        write(settings, { autoCompactEnabled: false });
        expect(readAutoCompactEnabled()).toBe(false);
        write(settings, { autoCompactEnabled: true });
        expect(readAutoCompactEnabled()).toBe(true);
        write(settings, '{not json');
        expect(readAutoCompactEnabled()).toBe(true);
    });

    // settings-reference: autoCompactEnabled is valid in any settings file.
    test('reads autoCompactEnabled through the project scopes too; the highest file that sets it decides', () => {
        const user = path.join(configDir(), 'settings.json');
        const project = path.join(configDir(), 'project', '.claude', 'settings.json');
        const local = path.join(configDir(), 'project', '.claude', 'settings.local.json');
        write(project, { autoCompactEnabled: false });
        expect(readAutoCompactEnabled()).toBe(false);
        write(user, { autoCompactEnabled: false });
        write(local, { autoCompactEnabled: true });
        expect(readAutoCompactEnabled()).toBe(true);
        // an explicit projectDir beats CLAUDE_PROJECT_DIR
        expect(readAutoCompactEnabled(path.join(configDir(), 'elsewhere'))).toBe(false);
        // and the window follows it
        expect(resolveAutoCompactWindow('claude-opus-5-5', 200_000, 1_000_000).source).toBe('auto-400k');
        write(local, { autoCompactEnabled: false });
        expect(resolveAutoCompactWindow('claude-opus-5-5', 200_000, 1_000_000)).toEqual({ tokens: 967_000, source: 'model-default' });
    });
});

describe('contextPercent', () => {
    test('clamps at 100', () => {
        expect(contextPercent(300_000, 200_000)).toBe(100);
    });
    test('clamps at 0', () => {
        expect(contextPercent(-5, 200_000)).toBe(0);
    });
    test('computes correctly', () => {
        expect(contextPercent(50_000, 200_000)).toBe(25);
    });
    test('handles zero window size', () => {
        expect(contextPercent(50_000, 0)).toBe(0);
    });
});

// Claude Code 2.1.334+ (docs, model-config § Compaction near 400K on a 1M
// model; settings-reference § modelSettings).
describe('400K auto default and per-model sizes', () => {
    const configDir = isolateAutoCompactEnv();
    const writeSettings = (obj: unknown): void => {
        fs.writeFileSync(path.join(configDir(), 'settings.json'), JSON.stringify(obj));
    };

    test('canonicalModelId strips [1m], dates, provider prefixes and versions', () => {
        expect(canonicalModelId('claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
        expect(canonicalModelId('claude-opus-4-7 [1M]')).toBe('claude-opus-4-7');
        expect(canonicalModelId('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
        expect(canonicalModelId('us.anthropic.claude-opus-4-7-v1:0')).toBe('claude-opus-4-7');
        expect(canonicalModelId('claude-opus-4-7@20260101')).toBe('claude-opus-4-7');
    });

    test('isNative1MModel follows the documented list', () => {
        for (const id of ['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-7', 'claude-opus-5-5[1m]']) {
            expect(isNative1MModel(id)).toBe(true);
        }
        for (const id of ['claude-opus-4-6', 'claude-sonnet-4-6[1m]', 'claude-haiku-4-5', 'claude-3-5-sonnet-20241022', 'my-gateway-model', undefined]) {
            expect(isNative1MModel(id)).toBe(false);
        }
    });

    test('auto on a native-1M model is ~367k; auto-compaction off keeps ~967k', () => {
        expect(autoCompactWindow(1_000_000, {}, null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: AUTO_400K_COMPACT_TOKENS, source: 'auto-400k' });
        expect(autoCompactWindow(1_000_000, {}, null, { model: 'claude-opus-5-5', autoCompact: false }))
            .toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'model-default' });
        expect(autoCompactWindow(1_000_000, {}, null, { model: 'claude-opus-4-6' }))
            .toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'model-default' });
        expect(autoCompactWindow(200_000, {}, null, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 167_000, source: 'model-default' });   // a native-1M model at 200K: assumed like DISABLE_1M
    });

    test('a settings size beats auto; a settings "auto" is auto; the env var beats both', () => {
        expect(autoCompactWindow(1_000_000, {}, 1_000_000, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'settings' });
        expect(autoCompactWindow(1_000_000, {}, 'auto', { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: AUTO_400K_COMPACT_TOKENS, source: 'auto-400k' });
        expect(autoCompactWindow(1_000_000, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k' }, 1_000_000, { model: 'claude-opus-5-5' }))
            .toEqual({ tokens: 467_000, source: 'env' });
    });

    test('resolveSessionWindow raises on a reading past 400K, keeps a remembered raise, and drops it when auto no longer applies', () => {
        const ctx = (n: number, boundary = false) => ({ inputTotal: n, outputTotal: 0, cached: 0, contextLength: n, ...(boundary ? { fromCompactBoundary: true as const } : {}) });
        const run = (c: ReturnType<typeof ctx> | null, wasRaised: boolean, model = 'claude-opus-5-5') => resolveSessionWindow(model, 200_000, 1_000_000, c, wasRaised);
        expect(run(ctx(390_000), false)).toEqual({ tokens: AUTO_400K_COMPACT_TOKENS, source: 'auto-400k', raised: false });
        expect(run(ctx(410_000), false)).toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'auto-raised', raised: true });
        expect(run(ctx(390_000), true).raised).toBe(true);          // shrank without compacting
        expect(run(null, true).raised).toBe(true);                  // no reading this tick
        expect(run(ctx(410_000, true), false).raised).toBe(false);  // a post-compaction reading
        expect(run(ctx(410_000), true, 'claude-opus-4-6')).toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'model-default', raised: false });
        writeSettings({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 500000 } } });
        expect(run(ctx(410_000), true)).toEqual({ tokens: 467_000, source: 'settings', raised: false });
    });

    test('resolveAutoCompactWindow reads autoCompactEnabled from the projectDir it is given', () => {
        const elsewhere = path.join(configDir(), 'elsewhere');
        fs.mkdirSync(path.join(elsewhere, '.claude'), { recursive: true });
        fs.writeFileSync(path.join(elsewhere, '.claude', 'settings.json'), JSON.stringify({ autoCompactEnabled: false }));
        expect(resolveAutoCompactWindow('claude-opus-5-5', 200_000, 1_000_000).source).toBe('auto-400k');
        expect(resolveAutoCompactWindow('claude-opus-5-5', 200_000, 1_000_000, { projectDir: elsewhere }))
            .toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'model-default' });
    });

    test('autoCompactEnabled false in settings keeps ~967k for a native-1M model', () => {
        writeSettings({ autoCompactEnabled: false });
        expect(resolveAutoCompactWindow('claude-opus-5-5', 200_000, 1_000_000)).toEqual({ tokens: ONE_M_AUTOCOMPACT_TOKENS, source: 'model-default' });
    });

    test('exceeds400kAuto fires only past 400K on the auto 400K window, never on a compact boundary', () => {
        const ctx = (n: number, boundary = false) => ({ inputTotal: n, outputTotal: 0, cached: 0, contextLength: n, ...(boundary ? { fromCompactBoundary: true as const } : {}) });
        expect(exceeds400kAuto('auto-400k', ctx(410_000))).toBe(true);
        expect(exceeds400kAuto('auto-400k', ctx(390_000))).toBe(false);
        expect(exceeds400kAuto('auto-400k', ctx(410_000, true))).toBe(false);
        expect(exceeds400kAuto('settings', ctx(900_000))).toBe(false);
        expect(exceeds400kAuto('auto-400k', null)).toBe(false);
    });
});
