import * as fs from 'fs';
import * as os from 'os';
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

/**
 * The repository root Claude Code keeps `settings.local.json` at (settings
 * docs, "Where Claude Code keeps the local file", since 2.1.211): the
 * directory holding `.git`, and for a linked worktree the main checkout's
 * root. Found by walking up and reading `.git`, never by running git, so the
 * hot path spawns nothing. Undefined outside a repository and when the root
 * is the home directory (the docs keep the file with `.claude/settings.json`
 * there).
 */
export function repoRootFor(dir: string): string | undefined {
    let cur = path.resolve(dir);
    for (let i = 0; i < 64; i++) {
        const dotGit = path.join(cur, '.git');
        let st: fs.Stats | undefined;
        try { st = fs.statSync(dotGit); } catch { /* none here */ }
        if (st) {
            let root = cur;
            if (st.isFile()) {
                // A linked worktree: `gitdir: <main>/.git/worktrees/<name>`.
                try {
                    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
                    const gitdir = m ? path.resolve(cur, m[1]!) : '';
                    const wt = /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitdir);
                    if (wt) root = wt[1]!;
                } catch { /* keep cur */ }
            }
            return root === os.homedir() ? undefined : root;
        }
        const parent = path.dirname(cur);
        if (parent === cur) return undefined;
        cur = parent;
    }
    return undefined;
}

/** Claude Code's settings files, highest scope first: the repository root's
 * local file (see repoRootFor), the starting directory's local file (an
 * earlier version's, still read, below the root's), the project's shared file,
 * then the user's. Managed settings are not read. */
export function settingsFiles(configDir: string, projectDir: string): string[] {
    const root = repoRootFor(projectDir);
    const local = path.join(projectDir, '.claude', 'settings.local.json');
    const rootLocal = root !== undefined ? path.join(root, '.claude', 'settings.local.json') : undefined;
    return [
        ...(rootLocal !== undefined && rootLocal !== local ? [rootLocal] : []),
        local,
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
