import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { idleCompactionEnabled, mainCacheTtl, readPromptCacheTtlSetting } from '../cache-ttl';

/** Precedence from the prompt-caching docs ("Choose the TTL yourself"):
 * FORCE_PROMPT_CACHING_5M > CLAUDE_CODE_PROMPT_CACHE_TTL > promptCacheTtl
 * setting > ENABLE_PROMPT_CACHING_1H > the plan default. */
describe('mainCacheTtl', () => {
    test('nothing set → plan default', () => {
        expect(mainCacheTtl({}, null)).toEqual({ ttl: 'default', source: 'plan default' });
    });

    test('DISABLE_PROMPT_CACHING turns caching off', () => {
        expect(mainCacheTtl({ DISABLE_PROMPT_CACHING: '1', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }, '1h').ttl).toBe('off');
    });

    test('FORCE_PROMPT_CACHING_5M beats everything else', () => {
        expect(mainCacheTtl({ FORCE_PROMPT_CACHING_5M: '1', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h', ENABLE_PROMPT_CACHING_1H: '1' }, '1h'))
            .toEqual({ ttl: '5m', source: 'FORCE_PROMPT_CACHING_5M' });
    });

    test('CLAUDE_CODE_PROMPT_CACHE_TTL beats the setting', () => {
        expect(mainCacheTtl({ CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }, '1h').ttl).toBe('5m');
    });

    test('an invalid env value is ignored, like Claude Code does', () => {
        expect(mainCacheTtl({ CLAUDE_CODE_PROMPT_CACHE_TTL: '300' }, '5m')).toEqual({ ttl: '5m', source: 'promptCacheTtl setting' });
    });

    test('the setting beats ENABLE_PROMPT_CACHING_1H', () => {
        expect(mainCacheTtl({ ENABLE_PROMPT_CACHING_1H: '1' }, '5m').ttl).toBe('5m');
        expect(mainCacheTtl({ ENABLE_PROMPT_CACHING_1H: '1' }, null)).toEqual({ ttl: '1h', source: 'ENABLE_PROMPT_CACHING_1H' });
    });
});

describe('readPromptCacheTtlSetting', () => {
    function layout(files: Record<string, unknown>): { configDir: string; projectDir: string; cleanup: () => void } {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ttl-'));
        const configDir = path.join(root, 'claude');
        const projectDir = path.join(root, 'proj');
        fs.mkdirSync(configDir, { recursive: true });
        fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
        for (const [rel, body] of Object.entries(files)) {
            fs.writeFileSync(path.join(root, rel), typeof body === 'string' ? body : JSON.stringify(body));
        }
        return { configDir, projectDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
    }

    test('local beats project beats user', () => {
        const l = layout({
            'claude/settings.json': { promptCacheTtl: '1h' },
            'proj/.claude/settings.json': { promptCacheTtl: '5m' },
            'proj/.claude/settings.local.json': { promptCacheTtl: '1h' }
        });
        try {
            expect(readPromptCacheTtlSetting(l.configDir, l.projectDir)).toBe('1h');
            fs.rmSync(path.join(l.projectDir, '.claude', 'settings.local.json'));
            expect(readPromptCacheTtlSetting(l.configDir, l.projectDir)).toBe('5m');
        } finally { l.cleanup(); }
    });

    test('idleCompaction: default on, a settings false or DISABLE_AUTO_COMPACT turns it off', () => {
        const l = layout({ 'claude/settings.json': { idleCompaction: false } });
        try {
            expect(idleCompactionEnabled({}, l.configDir, l.projectDir)).toBe(false);
            expect(idleCompactionEnabled({}, path.join(l.configDir, 'none'), l.projectDir)).toBe(true);
            expect(idleCompactionEnabled({ DISABLE_AUTO_COMPACT: '1' }, path.join(l.configDir, 'none'), l.projectDir)).toBe(false);
        } finally { l.cleanup(); }
    });

    test('invalid values and unreadable files are skipped', () => {
        const l = layout({
            'claude/settings.json': { promptCacheTtl: '5m' },
            'proj/.claude/settings.json': '{ not json',
            'proj/.claude/settings.local.json': { promptCacheTtl: '2h' }
        });
        try {
            expect(readPromptCacheTtlSetting(l.configDir, l.projectDir)).toBe('5m');
            expect(readPromptCacheTtlSetting(path.join(l.configDir, 'missing'), path.join(l.projectDir, 'missing'))).toBeNull();
        } finally { l.cleanup(); }
    });
});
