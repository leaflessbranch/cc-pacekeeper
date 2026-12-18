import { describe, expect, test } from 'bun:test';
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

    test('unparseable usage cache is flagged as format drift, not "never written"', async () => {
        const cacheFile = path.join(os.homedir(), '.cache', 'cc-pacekeeper', 'usage.json');
        const backup = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf8') : null;
        try {
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            fs.writeFileSync(cacheFile, '{"totally": "unexpected schema"');
            const checks = await runDoctor({ network: false });
            const usage = checks.find(c => c.name === 'usage cache');
            expect(usage?.severity).toBe('fail');
            expect(usage?.detail).toContain('drift');
        } finally {
            if (backup !== null) fs.writeFileSync(cacheFile, backup); else fs.rmSync(cacheFile, { force: true });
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
        const keys = ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT'];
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
});
