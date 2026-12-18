import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';

const ThresholdLevelsSchema = z.object({
    notify: z.number().min(0).max(100),
    warn: z.number().min(0).max(100),
    critical: z.number().min(0).max(100)
});

const ConfigSchema = z.object({
    thresholds: z.object({
        context: ThresholdLevelsSchema,
        five_hour: ThresholdLevelsSchema,
        weekly: ThresholdLevelsSchema
    }),
    debounce_seconds: z.number().int().nonnegative(),
    cache_ttl_seconds: z.number().int().positive(),
    context_window_size: z.number().int().positive(),
    project_denylist: z.array(z.string()),
    checkpoint_dir_name: z.string(),
    checkpoint: z.object({
        stale_after_days: z.number().int().positive(),
        archive_keep_days: z.number().int().positive(),
        resume_budget_chars: z.number().int().min(2_000).max(28_000),
        resume_mode: z.enum(['compact', 'clear']),
        resume_after_clear: z.boolean()
    }),
    time: z.object({
        idle_threshold_min: z.number().int().positive(),
        tool_tick_min: z.number().int().positive()
    }),
    // interval_min defaults to 30 to sit comfortably under the 1-hour prompt-cache
    // TTL that Claude Code requests automatically on a subscription. If you set
    // FORCE_PROMPT_CACHING_5M=1 (or run on an API key without
    // ENABLE_PROMPT_CACHING_1H), the TTL is 5m — lower interval_min accordingly.
    keepalive: z.object({
        enabled: z.boolean(),
        interval_min: z.number().int().positive(),
        // After this many hours of continuous idleness, tick.ts tells Claude to
        // tear down the recurring keepalive job rather than keep pinging forever.
        max_idle_hours: z.number().positive(),
        require_pending: z.boolean()
    }),
    bridge: z.object({
        enabled: z.boolean(),
        max_wait_min: z.number().int().positive()
    }),
    // Autonomous block renewal + subagent budget pause. See agent-budget.ts.
    auto: z.object({
        enabled: z.boolean(),
        five_hour_pct: z.number().min(0).max(100),
        subagent_pause_pct: z.number().min(0).max(100),
        wake_delay_min: z.number().int().positive()
    }),
    // Proactive presence detection (src/presence.ts). Linux-only probes; on
    // other platforms they all report unavailable and detection falls back to
    // the retroactive hook-gap signal.
    presence: z.object({
        enabled: z.boolean(),
        idle_minutes: z.number().int().positive(),
        probes: z.object({
            tmux: z.boolean(),
            tty: z.boolean(),
            ssh: z.boolean(),
            loginctl: z.boolean()
        })
    }),
    // Where to reach the user when they are away. Deliberately channel-
    // agnostic: `preferred` and `target` are opaque strings the plugin never
    // interprets, it only hands them back to Claude, which resolves them
    // against whatever MCP channel tools are actually loaded. No channel is
    // named anywhere in this codebase — users have different ones, and the
    // plugin cannot know which.
    channels: z.object({
        // The user's own labels for their channels, most-preferred first.
        preferred: z.array(z.string()),
        // Opaque destination id. Lives only in the user's local config.
        target: z.string(),
        // Set once the user has answered the onboarding prompt, so it stops.
        asked: z.boolean()
    }),
    share_ccstatusline_cache: z.boolean()
});

export type Config = z.infer<typeof ConfigSchema>;
export type ThresholdLevels = z.infer<typeof ThresholdLevelsSchema>;

export const DEFAULT_CONFIG: Config = {
    thresholds: {
        context:   { notify: 60, warn: 75, critical: 90 },
        five_hour: { notify: 70, warn: 85, critical: 95 },
        weekly:    { notify: 50, warn: 70, critical: 85 }
    },
    debounce_seconds: 60,
    cache_ttl_seconds: 180,
    context_window_size: 200_000,
    project_denylist: [],
    checkpoint_dir_name: '.claude-checkpoints',
    checkpoint: {
        stale_after_days: 14,
        archive_keep_days: 90,
        // Most characters `resume`/`peek` print; a longer checkpoint is shortened by section. At most 28,000: more cannot arrive inline (the post-compaction injection has its own 8,000).
        resume_budget_chars: 25_000,
        // 'clear' makes the critical-context directive end with "you can /clear" instead of relying on compaction.
        resume_mode: 'compact',
        // After /clear, tell the fresh session to resume the checkpoint the cleared session saved.
        resume_after_clear: true
    },
    time: {
        idle_threshold_min: 10,
        tool_tick_min: 5
    },
    keepalive: {
        enabled: true,
        interval_min: 30,
        max_idle_hours: 12,
        // Only keep the cache warm when something is pending (active checkpoint lane or paused handoff). Set false for the pre-0.6 always-on behavior.
        require_pending: true
    },
    bridge: {
        enabled: true,
        max_wait_min: 60
    },
    auto: {
        enabled: true,
        five_hour_pct: 85,
        subagent_pause_pct: 75,
        wake_delay_min: 3
    },
    presence: {
        enabled: true,
        idle_minutes: 10,
        probes: {
            tmux: true,
            tty: true,
            ssh: true,
            loginctl: true
        }
    },
    channels: {
        preferred: [],
        target: '',
        asked: false
    },
    share_ccstatusline_cache: false
};

function home(): string {
    return process.env.HOME ?? os.homedir();
}

export function configDir(): string {
    return path.join(home(), '.config', 'cc-pacekeeper');
}

export function configFile(): string {
    return path.join(configDir(), 'config.json');
}

// Back-compat re-exports as getter-style constants for tests/consumers.
export const CONFIG_DIR: string = configDir();
export const CONFIG_FILE: string = configFile();

function deepMergeDefaults<T>(value: unknown, defaults: T): T {
    if (typeof defaults !== 'object' || defaults === null || Array.isArray(defaults)) {
        return (value === undefined ? defaults : value as T);
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return defaults;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(defaults as Record<string, unknown>)) {
        out[key] = deepMergeDefaults(
            (value as Record<string, unknown>)[key],
            (defaults as Record<string, unknown>)[key]
        );
    }
    // Preserve unknown user keys (forward-compat).
    for (const key of Object.keys(value as Record<string, unknown>)) {
        if (!(key in out)) {
            out[key] = (value as Record<string, unknown>)[key];
        }
    }
    return out as T;
}

export function loadConfig(): Config {
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    } catch {
        return DEFAULT_CONFIG;
    }
    const merged = deepMergeDefaults(raw, DEFAULT_CONFIG);
    const parsed = ConfigSchema.safeParse(merged);
    if (!parsed.success) {
        // One invalid value would otherwise silently discard the entire user
        // config. Name the offending paths on stderr so the misconfig is
        // visible, then fall back to defaults. stderr is safe here: hooks
        // return their payload on stdout.
        const where = parsed.error.issues
            .map(i => `${i.path.join('.')}: ${i.message}`)
            .join('; ');
        console.error(`[cc-pacekeeper] ignoring invalid config (${configFile()}): ${where}`);
        return DEFAULT_CONFIG;
    }
    return parsed.data;
}

/**
 * Validation issues for the on-disk config, for doctor.
 * null = no config file (defaults in use); non-empty = unparseable or invalid
 * (defaults in use); [] = file valid after defaults merge.
 */
export function configValidationIssues(): string[] | null {
    let rawText: string;
    try {
        rawText = fs.readFileSync(configFile(), 'utf8');
    } catch {
        return null; // no config file — defaults in use
    }
    let raw: unknown;
    try {
        raw = JSON.parse(rawText);
    } catch {
        return ['file exists but is not valid JSON'];
    }
    const parsed = ConfigSchema.safeParse(deepMergeDefaults(raw, DEFAULT_CONFIG));
    return parsed.success ? [] : parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`);
}

export function bootstrapConfigIfMissing(): void {
    const file = configFile();
    if (fs.existsSync(file)) return;
    try {
        fs.mkdirSync(configDir(), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2));
    } catch {
        // Non-fatal; loadConfig falls back to defaults.
    }
}

export function isProjectDenied(cwd: string, cfg: Config): boolean {
    return cfg.project_denylist.some(prefix => cwd === prefix || cwd.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'));
}
