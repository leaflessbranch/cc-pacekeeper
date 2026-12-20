import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatDoctorReport, runDoctor, type DoctorCheck } from '../doctor';

describe('doctor', () => {
    test('offline run produces every check with a severity', async () => {
        const checks = await runDoctor({ network: false });
        const names = checks.map(c => c.name);
        for (const expected of ['runtime', 'credentials', 'usage cache', 'config', 'context window override', 'auto-compact window', 'model-info cache', 'state dirs', 'keepalive waiter', 'prompt cache TTL', 'idle compaction', 'hook crashes', 'plugin version', 'session env']) {
            expect(names).toContain(expected);
        }
        for (const c of checks) {
            expect(['ok', 'warn', 'fail']).toContain(c.severity);
            expect(c.detail.length).toBeGreaterThan(0);
        }
    });

    test('report renders one line per check with severity glyph', () => {
        const checks: DoctorCheck[] = [
            { name: 'runtime', severity: 'ok', detail: 'bun 1.3.14' },
            { name: 'credentials', severity: 'warn', detail: 'none found' }
        ];
        const out = formatDoctorReport(checks);
        expect(out).toContain('✓ runtime — bun 1.3.14');
        expect(out).toContain('⚠ credentials — none found');
    });

    // The cache path is fixed at import time from HOME, so run doctor in a
    // child with a sandboxed HOME instead of touching the developer's cache.
    test('unparseable usage cache is flagged as format drift, not "never written"', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-usage-'));
        try {
            fs.mkdirSync(path.join(home, '.cache', 'cc-pacekeeper'), { recursive: true });
            fs.writeFileSync(path.join(home, '.cache', 'cc-pacekeeper', 'usage.json'), '{"totally": "unexpected schema"');
            const res = spawnSync('bun', ['run', path.join(import.meta.dir, '..', 'checkpoint-cli.ts'), 'doctor'], {
                env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
                encoding: 'utf8'
            });
            const line = (res.stdout ?? '').split('\n').find(l => l.includes('usage cache')) ?? '';
            expect(line).toContain('✗');
            expect(line).toContain('drift');
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    test('transcript check runs only when a path is given, and parses a healthy transcript', async () => {
        const none = await runDoctor({ network: false });
        expect(none.find(c => c.name === 'transcript format')).toBeUndefined();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-transcript-'));
        const tp = path.join(tmp, 't.jsonl');
        fs.writeFileSync(tp, JSON.stringify({ type: 'assistant', message: { model: 'claude-fable-5', usage: { input_tokens: 5 } } }) + '\n');
        const withT = await runDoctor({ network: false, transcript: tp });
        const t = withT.find(c => c.name === 'transcript format');
        expect(t?.severity).toBe('ok');
        const bad = await runDoctor({ network: false, transcript: path.join(tmp, 'missing.jsonl') });
        expect(bad.find(c => c.name === 'transcript format')?.severity).toBe('fail');
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('auto-compact window: lists the saved windows it finds, names no model of its own, and says what a hook cannot see', async () => {
        const keys = ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_REMOTE'];
        const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-window-'));
        const detail = async () => (await runDoctor({ network: false })).find(c => c.name === 'auto-compact window')!.detail;
        try {
            for (const k of keys) delete process.env[k];
            process.env.CLAUDE_CONFIG_DIR = tmp;
            process.env.CLAUDE_PROJECT_DIR = path.join(tmp, 'project');
            const none = await detail();
            expect(none).toContain('no window saved');
            expect(none).toContain('--autocompact');
            expect(none).not.toContain('claude-opus-5-5');

            fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ autoCompactWindow: 300000, modelSettings: { 'claude-fable-5-2': { autoCompactWindow: 1000000 } } }));
            fs.mkdirSync(path.join(tmp, 'project', '.claude'), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'project', '.claude', 'settings.json'), JSON.stringify({ modelSettings: { 'claude-sonnet-5-5': { autoCompactWindow: 'auto' } } }));
            const saved = await detail();
            expect(saved).toContain('claude-fable-5-2=1000000');
            expect(saved).toContain('all models=300000');
            expect(saved).toContain('claude-sonnet-5-5=auto');
            expect(saved.indexOf('claude-sonnet-5-5')).toBeLessThan(saved.indexOf('claude-fable-5-2'));   // project before user

            process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '500k';
            process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '80';
            const env = await detail();
            expect(env).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW=500k');
            expect(env).not.toContain('claude-fable-5-2');
            expect(env).toContain('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=80');
        } finally {
            for (const k of keys) {
                if (prev[k] === undefined) delete process.env[k];
                else process.env[k] = prev[k];
            }
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    test('auto-compact window: prints the window that applies, hides alias keys, and words the auto-compaction-off case', async () => {
        const keys = ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_REMOTE'];
        const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-window2-'));
        const detail = async () => (await runDoctor({ network: false })).find(c => c.name === 'auto-compact window')!.detail;
        try {
            for (const k of keys) delete process.env[k];
            process.env.CLAUDE_CONFIG_DIR = tmp;
            process.env.CLAUDE_PROJECT_DIR = path.join(tmp, 'project');
            fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ autoCompactWindow: 50000, modelSettings: { opus: { autoCompactWindow: 400000 }, 'claude-fable-5-2[1m]': { autoCompactWindow: 'auto' } } }));
            const saved = await detail();
            expect(saved).toContain('all models=100000');          // clamped, not the raw 50000
            expect(saved).not.toContain('opus=');                   // an alias can never match a model id
            expect(saved).toContain('claude-fable-5-2=auto');       // the canonical id, as it is matched
            fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ modelSettings: { 'my-gateway-model': { autoCompactWindow: 400000 }, sonnet: { autoCompactWindow: 300000 } } }));
            fs.mkdirSync(path.join(tmp, 'project', '.claude'), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'project', '.claude', 'settings.json'), JSON.stringify({ modelSettings: { opus: { autoCompactWindow: 300000 } } }));
            const gateway = await detail();
            expect(gateway).toContain('my-gateway-model=400000');   // a gateway id can match, so it is shown
            expect(gateway).not.toContain('sonnet=');
            expect(gateway).not.toContain(': ;');                    // an alias-only file lists nothing
            expect(gateway).not.toContain('settings.json: .');
            fs.rmSync(path.join(tmp, 'project'), { recursive: true });

            process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '50000';
            expect(await detail()).toContain('sets a window of 100000');

            process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '80';
            expect(await detail()).toContain('80% of (the window minus 20K');
            process.env.DISABLE_AUTO_COMPACT = 'yes';
            const off = await detail();
            expect(off).toContain('Auto-compaction is off');
            expect(off).toContain('A window above is still applied as written');
            expect(off).toContain('is ignored while auto-compaction is off');
        } finally {
            for (const k of keys) {
                if (prev[k] === undefined) delete process.env[k];
                else process.env[k] = prev[k];
            }
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
