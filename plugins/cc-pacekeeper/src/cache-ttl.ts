import * as fs from 'fs';
import * as path from 'path';

/**
 * The main conversation's prompt-cache lifetime as the user configured it.
 * Keepalive warms the cache every ~interval_min (30) minutes, which only helps
 * on the 1-hour TTL: on 5 minutes the cache is long gone before a ping fires.
 *
 * Precedence (docs, prompt-caching "Choose the TTL yourself"; settings
 * reference "promptCacheTtl"): FORCE_PROMPT_CACHING_5M=1, then
 * CLAUDE_CODE_PROMPT_CACHE_TTL ("5m"/"1h" only; other values are ignored),
 * then the promptCacheTtl setting, then ENABLE_PROMPT_CACHING_1H=1, then the
 * plan default (1h for a subscription within plan usage, 5m on usage credits
 * or an API key — keepalive.ts's onUsageCredits covers the credits case).
 * DISABLE_PROMPT_CACHING=1 turns caching off altogether.
 */

export type CacheTtl = '5m' | '1h' | 'off' | 'default';

function validTtl(v: unknown): '5m' | '1h' | null {
    return v === '5m' || v === '1h' ? v : null;
}

export function mainCacheTtl(env: Record<string, string | undefined>, setting: '5m' | '1h' | null): { ttl: CacheTtl; source: string } {
    if (env.DISABLE_PROMPT_CACHING === '1') return { ttl: 'off', source: 'DISABLE_PROMPT_CACHING' };
    if (env.FORCE_PROMPT_CACHING_5M === '1') return { ttl: '5m', source: 'FORCE_PROMPT_CACHING_5M' };
    const fromEnv = validTtl(env.CLAUDE_CODE_PROMPT_CACHE_TTL);
    if (fromEnv) return { ttl: fromEnv, source: 'CLAUDE_CODE_PROMPT_CACHE_TTL' };
    if (setting) return { ttl: setting, source: 'promptCacheTtl setting' };
    if (env.ENABLE_PROMPT_CACHING_1H === '1') return { ttl: '1h', source: 'ENABLE_PROMPT_CACHING_1H' };
    return { ttl: 'default', source: 'plan default' };
}

/** Claude Code's settings files, highest scope first: project local,
 * project, user. Managed settings are not read. */
export function settingsFiles(configDir: string, projectDir: string): string[] {
    return [
        path.join(projectDir, '.claude', 'settings.local.json'),
        path.join(projectDir, '.claude', 'settings.json'),
        path.join(configDir, 'settings.json')
    ];
}

/** A settings key from the settings files, highest scope first (see
 * settingsFiles). A value `accept` rejects (wrong type, invalid) falls
 * through to the next scope. */
export function readSettingFromScopes<T>(configDir: string, projectDir: string, key: string, accept: (v: unknown) => T | null): T | null {
    for (const file of settingsFiles(configDir, projectDir)) {
        try {
            const v = accept((JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>)[key]);
            if (v !== null) return v;
        } catch { /* missing or unparseable: next scope */ }
    }
    return null;
}

export function readPromptCacheTtlSetting(configDir: string, projectDir: string): '5m' | '1h' | null {
    return readSettingFromScopes(configDir, projectDir, 'promptCacheTtl', validTtl);
}

/**
 * Whether Claude Code's idle compaction is on (settings reference,
 * "idleCompaction": boolean, default true, v2.1.290+; DISABLE_AUTO_COMPACT
 * turns it off with auto-compaction). It compacts a conversation of 200K+
 * tokens on the 1-hour TTL after about an hour without a request.
 */
export function idleCompactionEnabled(env: Record<string, string | undefined>, configDir: string, projectDir: string): boolean {
    if (env.DISABLE_AUTO_COMPACT === '1') return false;
    return readSettingFromScopes(configDir, projectDir, 'idleCompaction', v => typeof v === 'boolean' ? v : null) ?? true;
}

/** True when keepalive cannot help: caching off, or a 5-minute TTL. */
export function keepaliveUseless(ttl: CacheTtl): boolean {
    return ttl === 'off' || ttl === '5m';
}
