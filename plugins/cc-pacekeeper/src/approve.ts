#!/usr/bin/env bun
import { loadConfig, bootstrapConfigIfMissing } from './config';
import { scanKeepaliveState, scanMarkerCreates } from './keepalive';
import { RESUME_MARKER } from './agent-budget';
import { isValidSessionId, waiterCommand, WAITER_DESCRIPTION } from './idle-wait';
import { z } from 'zod';

/**
 * Auto-approval is gated on the FULL cron payload matching one of the plugin's
 * own scheduling templates — not mere marker presence. The markers are public
 * strings in a public repo, so any content the main agent ingests could ask it
 * to create a cron whose prompt embeds a marker; marker-presence approval would
 * waive the user's permission prompt for that injected job. Validating the whole
 * shape (recurring flag + cron form + marker position + length cap) closes that
 * hole: an injected job that isn't literally the plugin's keepalive/wake
 * template falls through to the normal permission flow.
 */

// Prompts from the plugin's own templates are short one-liners; anything longer
// smells like scope escalation smuggled into the prompt body.
const MAX_PROMPT_LEN = 1000;

function inRange(field: string, lo: number, hi: number): boolean {
    if (!/^\d{1,2}$/.test(field)) return false;
    const n = Number(field);
    return n >= lo && n <= hi;
}

/**
 * The keepalive idle waiter (keepaliveDirective in keepalive.ts): a background
 * Bash call whose command is EXACTLY the plugin's own waiter invocation for a
 * well-formed session id, with exactly the instructed description. Anything else, including the same command with
 * extra shell text or without run_in_background, falls through to the user.
 */
function isIdleWaiter(input: Record<string, unknown>): boolean {
    if (input.run_in_background !== true) return false;
    // The wake notification is recognised by this description; a reworded one
    // goes to the user instead of starting silently.
    if (input.description !== WAITER_DESCRIPTION) return false;
    const command = input.command;
    if (typeof command !== 'string') return false;
    const m = / --session ([^ ]+)$/.exec(command);
    if (!m || !isValidSessionId(m[1]!)) return false;
    return command === waiterCommand(m[1]!);
}

/**
 * Wake one-shot shape (formatAutoLoopDirective in tick.ts):
 *   "Schedule a ONE-SHOT CronCreate at <ISO> ... whose prompt starts with the
 *    literal marker [pacekeeper-resume]".
 * A single future fire pins minute/hour/day-of-month/month to specific values
 * (no wildcards in those four fields); day-of-week may be `*` or a specific day.
 */
function isWakeOneShot(input: Record<string, unknown>): boolean {
    const prompt = input.prompt;
    if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT_LEN) return false;
    if (!prompt.startsWith(RESUME_MARKER)) return false;
    if (input.recurring !== false) return false;
    if (typeof input.cron !== 'string') return false;
    const fields = input.cron.trim().split(/\s+/);
    if (fields.length !== 5) return false;
    const [min, hr, dom, mon, dow] = fields;
    if (!inRange(min!, 0, 59) || !inRange(hr!, 0, 23) || !inRange(dom!, 1, 31) || !inRange(mon!, 1, 12)) return false;
    // day-of-week is the only field allowed to stay unpinned.
    return dow === '*' || inRange(dow!, 0, 7);
}

async function readRawStdin(): Promise<unknown> {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk.toString();
    if (raw.trim() === '') return {};
    try { return JSON.parse(raw); } catch { return {}; }
}

/**
 * PreToolUse hook for cron tools and Bash. Auto-approves ONLY the calls this
 * plugin itself instructs (the keepalive idle waiter, the wake one-shot, and
 * deleting the plugin's own cron jobs), so the user isn't prompted for its
 * own background cache-warming. Everything else falls through
 * to normal permission handling (emit {}).
 */

const ToolInputSchema = z.object({
    tool_name: z.string().optional(),
    tool_input: z.record(z.string(), z.unknown()).optional(),
    transcript_path: z.string().optional(),
    // Present only inside subagent hook calls. [G7] Wake-arming (RESUME_MARKER
    // auto-approval) is exclusively the main loop's job — a subagent CronCreate
    // carrying the marker falls through to normal permissions instead.
    agent_id: z.string().optional()
});

function allow(reason: string): void {
    process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            permissionDecisionReason: reason
        }
    }));
}

function passthrough(): void {
    process.stdout.write('{}');
}

async function main(): Promise<void> {
    const stdin = await readRawStdin();
    const parsed = ToolInputSchema.safeParse(stdin);
    const data = parsed.success ? parsed.data : {};

    bootstrapConfigIfMissing();
    const cfg = loadConfig();
    if (!cfg.keepalive.enabled) return passthrough();

    const toolName = data.tool_name;
    const input = data.tool_input ?? {};

    if (toolName === 'Bash') {
        // Main thread only, same rule as the wake one-shot.
        if (!data.agent_id && isIdleWaiter(input)) return allow('pacekeeper keepalive idle waiter');
        return passthrough();
    }

    if (toolName === 'CronCreate') {
        // Recurring keepalive crons are no longer instructed, so none is
        // auto-approved. [G7] Wake one-shot, but only on the main thread — a subagent marker
        // CronCreate falls through even if its shape is otherwise valid.
        if (!data.agent_id && isWakeOneShot(input)) {
            return allow('pacekeeper auto-wake one-shot');
        }
        return passthrough();
    }

    if (toolName === 'CronDelete') {
        // Id-scoped: auto-approve only when the target id is a job the plugin
        // itself scheduled and still has pending, recovered from the transcript
        // (keepalive or wake one-shot). The id is system-assigned and only
        // appears in the CronCreate tool_result, so an unrecoverable or unknown
        // id gives us nothing to match — fall through to the user rather than
        // approve a delete of an arbitrary job blind.
        const id = input.id;
        if (typeof id !== 'string' || !data.transcript_path) return passthrough();
        const known = new Set<string>();
        const ka = scanKeepaliveState(data.transcript_path);
        if (ka.hasPending && ka.pendingTaskId) known.add(ka.pendingTaskId);
        const wake = scanMarkerCreates(data.transcript_path, RESUME_MARKER);
        if (wake.hasPending && wake.pendingTaskId) known.add(wake.pendingTaskId);
        if (known.has(id)) return allow('pacekeeper cron cancel (known job id)');
        return passthrough();
    }

    return passthrough();
}

main().catch(() => {
    // On any error, never auto-approve — fall through to normal handling.
    try { process.stdout.write('{}'); } catch { /* ignore */ }
});
