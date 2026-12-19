# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A Claude Code **plugin marketplace** repo. The root holds `.claude-plugin/marketplace.json`; the Claude plugin lives at `plugins/cc-pacekeeper/`. The plugin injects usage-limit data (context %, 5-hour block %, weekly limits) into Claude's context via hooks so Claude self-paces, warns at thresholds, and writes resumable checkpoints before hitting walls.

An independent, opt-in **Codex** port lives at `plugins/codex-pacekeeper/` (own Codex marketplace entry in `.agents/plugins/marketplace.json`, own state, own checkpoint subtree), and `tests/parity/` runs both packages' functions on the same inputs. The Claude package is the reference behavior: a Codex change that diverges from it needs a reason recorded in `docs/codex-acceptance.md`. See "Codex package" below.

Runtime is **Bun** (no build step — the bash shims in `bin/` `exec bun run` the TypeScript directly). TypeScript is strict, `noEmit`, checked only.

## Commands

All commands run from `plugins/cc-pacekeeper/`:

```
bun install          # required once per clone (tests fail with "Cannot find package 'zod'" otherwise)
bun test             # full suite (bun:test, colocated in src/__tests__/)
bun test src/__tests__/state.test.ts        # single file
bun test -t 'escalate'                      # filter by test name
bun run typecheck    # tsc --noEmit
bun run src/checkpoint-cli.ts doctor [--network] [--transcript <path>]  # env preflight: creds, caches, config, version skew, crash breadcrumbs
```

Codex package and parity suite (each needs its own `bun install`; parity also needs `plugins/cc-pacekeeper` installed):

```
(cd plugins/codex-pacekeeper && bun install && bun test && bun run typecheck)
(cd tests/parity && bun install && bun test && bun run typecheck)
plugins/codex-pacekeeper/bin/pacekeeper-checkpoint doctor   # inside a Codex session
```

Test rules: the suite must not depend on the developer's machine — isolate `HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_PROJECT_DIR`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`, `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT`, `CLAUDE_CODE_REMOTE` in any test that reads them (`isolateAutoCompactEnv` in ctx-tokens.test.ts is the pattern). Fixtures that must be a "safe root" cannot live under `os.tmpdir()` (`isUnsafeRoot` refuses it) — use a git-initialised dir under `src/__tests__/.*-fixtures/`, removed in `finally`. Bun ignores `process.exitCode = undefined`; reset to `0`.

Dev install: `/plugin marketplace add <path to this checkout>` replaces the GitHub `cc-pacekeeper` marketplace and uninstalls the plugin; then `claude plugin install cc-pacekeeper@cc-pacekeeper`. Shims exec the source from the cache dir, which is a **snapshot copied at install time**, not a link to the checkout: new commits do NOT reach the running hooks, and `claude plugin update` reports "already latest" while the version string is unchanged. To refresh, `claude plugin uninstall cc-pacekeeper && claude plugin install cc-pacekeeper@cc-pacekeeper` (observed live: a wake tick ran week-old code and missed a checkpoint the fix in the checkout would have found). Re-add `leaflessbranch/cc-pacekeeper` afterwards.

`docs/superpowers/` and `.superpowers/` are working files — never commit them.

The suite must be fully green on both macOS and Linux — CI (`.github/workflows/ci.yml`) enforces it. There are no "known failures"; treat any failure as real. Historical note: six macOS failures were once tolerated as environment-sensitive — they turned out to be three genuine production bugs (`setsid` missing, `/proc` liveness, `/tmp` symlink evasion), all fixed. Don't re-normalize a red suite.

## Architecture

### Hook pipeline

`hooks/hooks.json` wires Claude Code hook events to bash shims in `bin/`, each of which execs a `src/*.ts` entrypoint. Hooks read the event JSON from stdin and reply by printing JSON to stdout (`hookSpecificOutput.additionalContext` to inject text, `{}` to stay silent) — see `src/hook-io.ts`.

- **`pacekeeper-tick` → `src/tick.ts`** — the orchestrator (~700 lines), fired on SessionStart, UserPromptSubmit, PreToolUse, Stop, SubagentStart/Stop. Computes a meter `Snapshot` (`thresholds.ts`), formats the `[pacekeeper]` status line and any threshold directives, and decides whether to inject.
- **`SessionEnd` (also `pacekeeper-tick`)** — the branch returns first, before any usage, git or session-state work (it reads the config file only to honour the denylist): the event has a 1.5 s budget that a plugin hook's `timeout` does not raise. On `reason: clear` it records the cleared session in `clear-handoff.ts`; the next `SessionStart(source: clear)` of the same process (linked by `CLAUDE_PID`; no pid, no hand-off) takes the record and tells the fresh session to run `resume` for the checkpoint that session saved.
- **`pacekeeper-refresh` → `src/refresh.ts`** — PostToolUse. The shim captures stdin to a temp file and spawns the refresh **detached** so the hook returns in milliseconds; the child refreshes the usage cache (self-gated on staleness) and the per-model `max_input_tokens` cache.
- **`pacekeeper-approve` → `src/approve.ts`** — PreToolUse on `CronCreate|CronDelete|Bash`. Auto-approves only the plugin's own wake cron, deletes of its own cron ids, and the exact keepalive waiter command with its exact description; everything else falls through to normal permissions.
- **`pacekeeper-idle-wait` → `src/idle-wait.ts`** — the keepalive. Not a hook: Claude starts it as a background Bash task (Stop directive, or the keepalive turn itself), it polls the session's latest `lastEventAt` (main thread or any `sid:agentId` subagent entry) and exits after `keepalive.interval_min` idle, and the task-completion notification wakes the session. Registry: `~/.cache/cc-pacekeeper/waiters/<sid>.json` (pid liveness). tick.ts recognises the wake by the whole prompt being one `<task-notification>` whose summary quotes `WAITER_DESCRIPTION`, or whose output file holds only the waiter's marker line (a reworded description would otherwise turn every wake into user activity and keepalive would never give up). **Never answer a keepalive with `decision: block`**: Claude Code always shows a block and the desktop app pushes it to every device — that is why keepalive stopped being a recurring cron (a cron fires during activity too).
- **No PreCompact hook.** Claude Code's `PreCompact` cannot inject context (it discards `systemMessage`; its only power is blocking compaction) and nothing can run between it and the summary, so a "save before compaction" nudge there never reached Claude. The actionable moments are ctx critical (auto-save directive) and `SessionStart` with `source: "compact"` (`buildPostCompactContext` in tick.ts re-injects this session's checkpoint).
- **`pacekeeper-checkpoint` → `src/checkpoint-cli.ts`** and **`pacekeeper-worktrees` → `src/worktrees.ts`** — CLIs invoked by the skills, not by hooks.
- **Hook facts that gate design** (hooks reference, 2026-09): `PreCompact`/`PostCompact` cannot inject; `SessionStart` (`source`: startup/resume/clear/compact/fork) can, but `source: clear` names no previous session; `SessionEnd` carries `reason` (`clear`, ...) and its output is discarded; `Stop` carries `stop_hook_active`, `session_crons` and `background_tasks`; `additionalContext` over 10,000 chars becomes a file path plus a 2,000-char preview, so `buildPostCompactContext` budgets the whole block. Transcripts mark compaction with `{"type":"system","subtype":"compact_boundary","compactMetadata":{"postTokens":N}}`.
- **`pacekeeper-presence-watch` → `src/presence-watch.ts`** — not a hook. Declared in `monitors/monitors.json` as a plugin **monitor**: Claude Code starts it for the session's lifetime and delivers each stdout line to Claude as a notification. This exists because hook events fire only while a session is active, so no hook can observe the user *departing* — sampling stops the moment they leave. Monitors are an experimental plugin component and their manifest schema may change; they also cannot read `${user_config.*}`, so the script calls `loadConfig()` itself.

### Data flow and state locations

- **Usage data** comes from vendored ccstatusline code (`src/vendor/`), cached in `~/.cache/cc-pacekeeper/`. Context % is computed from the transcript JSONL (`ctx-tokens.ts`) as a fraction of Claude Code's **auto-compact window** (`autoCompactWindow()` in `ctx-tokens.ts`. The window: `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (k/M suffixes, a plain number is tokens, anything else ignored) → the settings files (`settings.local.json` is read at the repository root, the main checkout's in a linked worktree, as well as the starting directory; found by walking up for `.git`, never by spawning git), project-local then project then user, where the first file that names the model under `modelSettings` or sets a top-level `autoCompactWindow` decides and the model's entry wins in that file (`readWindowSetting`; managed settings and the `--autocompact` flag are not visible to a hook) → `auto`. An explicit window compacts 33K below it (documented for 400K and 1M, seen live at 100K and 200K); `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` can move that earlier, to a percentage of the window minus an inferred 20K, and has no effect on a model that compacts at its full limit (and makes the native-1M default 1M, except in a cloud session, `CLAUDE_CODE_REMOTE`). `autoCompactEnabled` is read through the same scopes, and `DISABLE_AUTO_COMPACT`/`DISABLE_COMPACT` take `1`/`true`/`yes`/`on`. Subagent ticks carry no ctx reading: a subagent hook's `transcript_path` is the parent's. `auto` is ~367K on native-1M models (Fable, Sonnet 5+, Haiku 5.5, Opus 4.7+; Claude Code 2.1.334+), ~967K once the session is seen past 400K uncompacted (`resolveSessionWindow`; remembered as `autoWindowRaised` in session-state until it compacts), for other 1M windows and with auto-compaction off, under 1M, 33K below the window for Sonnet 4.6, Opus 4.6 and native-1M models held at 200K (`compactsEarlyBelow1M`), else the full window), with the model's window itself from the hook's `context_window.context_window_size` when Claude Code sends it (tool/Stop hooks, 2.1.345+; remembered per session+model as `harnessContextWindow` for UserPromptSubmit), else the `model-info.ts` cache. The vendored `USABLE_CONTEXT_RATIO` (0.8) is no longer used — it made 1M models read ~95% at a real 760K and drove premature session cycling.
- **Config** is `~/.config/cc-pacekeeper/config.json`, zod-validated with bootstrapped defaults (`config.ts`). Thresholds, debounce, keepalive, bridge, and the `auto` (autonomous renewal) block all live here.
- **Injection debounce** (`state.ts`) and **per-session timeline** (`session-state.ts`) live in `~/.cache/cc-pacekeeper/`. Everything is keyed by `stateKey(sessionId, agentId)` — `sid` for the main thread, `sid:agentId` for subagents — so subagent ticks don't share (and starve on) the main thread's debounce entries. `agentId === undefined` is how tick.ts distinguishes main-thread-only behavior (AFK, keepalive, arbitrage, auto-loop) from subagent ticks.
- **Checkpoints** are written to the project's `.claude-checkpoints/` (never `/tmp` — `resolve-root.ts` resolves the root via `--cwd` flag → transcript cwd → git toplevel → `process.cwd()`, refusing transient/broad dirs). Markdown files with YAML frontmatter, organized in named **lanes** (default: sanitized git branch); saving supersedes only the same lane. `resume` archives the file to `archive/` — the files themselves are the registry, there is no separate index. Every lookup in tick.ts goes through `lookupRoot(cwd)` (`resolve-root.ts`) so a session running in a linked worktree finds the checkpoints the CLI anchored at the main root. `budgetMarkdown` (`checkpoint-view.ts`) is the one function that shortens a checkpoint, for `resume`, `peek` and the post-compaction injection; its result never exceeds the budget.
- **Session id in the CLI comes from `CLAUDE_CODE_SESSION_ID`** (exported to the Bash tool; matches the hook's `session_id`). `$CLAUDE_SESSION_ID` and `$CLAUDE_TRANSCRIPT_PATH` do not exist. `save`/`resume` find the transcript by scanning `<config dir>/projects/*/<sid>.jsonl` (`transcriptPathForSession`), stamp the id only when that transcript exists (on `--continue` the Bash id can be the startup id), and `newestSince` falls back to the newest candidate when no stamp matches — the concurrent-session guard is ordering, not exclusion.
- **Goal lock** (`laneGoalAnchor`, `goalSection` in `checkpoint.ts`): `save` refuses a changed `## Goal` for the lane's newest active-or-resumed checkpoint within `stale_after_days` unless `--goal-changed`; a goal-less body is never refused and dissolves the lock. Recency is `max(created_at, resumed_at)` in both the anchor and `newestSince` — keep them identical.
- **Frontmatter is parsed by a hand-rolled `parseYaml`** in `checkpoint.ts`: an empty scalar (`session_id:`) reads as `''`, keys with indented children as objects/arrays, `true`/`false`/numbers are typed. Guard optional strings with `typeof x === 'string'`, never `=== undefined` alone, and write tests against the on-disk form real checkpoints have (blank line, not absent key).
- **Subagent handoffs** (`agent-budget.ts`) follow the same files-are-the-registry pattern in `.claude-checkpoints/handoffs/`. Spawned agents get a budget contract with a pause threshold; on hitting it they write a handoff and return `PAUSED-BUDGET <agent_id>`. Contracts embed the **absolute** CLI path (`checkpointCliPath()`) because the PATH shim isn't visible inside subagent Bash.

### Marker strings

Behavior is coordinated through markers: `[pacekeeper]` (status lines), the keepalive marker (`keepalive.ts`), and `[pacekeeper-resume]` (`agent-budget.ts`, the auto-wake prompt after a 5h block reset). Prompt-classification gates match markers only at the START of a prompt (`tick.ts` `promptStartsWithMarker`) — text merely *quoting* a marker must pass through; an `.includes()` check once suppressed real user messages that quoted the marker. Transcript *scans* stay permissive by design. `approve.ts` auto-approves cron calls only on full-payload template validation, never marker presence, and the waiter only as its exact command string and description. Changing a marker or its anchoring breaks these seams — grep all usages first.

### Diagnostics and platform

- **`doctor`** (`src/doctor.ts`, CLI verb) — ✓/⚠/✗ environment checks; grows a check whenever a new silent-failure mode is found. Hook entrypoints record crashes to `~/.cache/cc-pacekeeper/crash-log.json` via `src/crash-log.ts` — hooks swallow errors by design, so that file is the only trace a crash leaves.
- **`src/model-family.ts`** — the one table to extend when Anthropic ships a new model family.
- **Presence** (`src/presence.ts`) fuses four Linux probes into `online`/`afk`/`unknown` via a priority ladder with one asymmetry that is load-bearing: **an unavailable probe never votes `afk`**. Degradation fails toward "assume present", because a false `afk` reroutes output away from a user who is sitting there watching. Presence also requires *attachment plus recent activity*, never mere connection existence — a live SSH socket lingers for minutes after a laptop closes, so it is the most tempting signal and the one that lies. `isAway()` is a cheap state-file read for the hot path; the monitor does the probing.
- **Channels are never named in this codebase** (`src/channels.ts`). Users configure different ones, so `channels.preferred`/`target` are opaque strings the plugin stores and hands back verbatim — Claude resolves them at send time against the tools actually loaded, which the plugin cannot see. A test asserts no channel name appears in plugin output; keep it that way.
- **Keepalive is need-based** (`keepalive.require_pending`, default true): the idle waiter is started only while an active checkpoint lane or paused handoff exists. Never in an unattended run (`CLAUDE_CODE_SESSION_ATTENDED=0`, undocumented, seen on 2.1.345 to 2.1.352): `claude -p` stays open until every background command the main conversation started exits.
- **Plugin monitors do not start in desktop-app sessions** (observed 2026-12, app sessions run Claude Code with `--output-format stream-json`; only CLI sessions had the presence monitor). Anything that must work in the app cannot rely on `monitors/monitors.json`; background Bash tasks do work there.
- macOS and Linux are both supported (credentials come from `~/.claude/.credentials.json` or the macOS Keychain; `getUsageToken` is memoized per hook process). Native Windows is not.

### Vendored code

`src/vendor/` is derived from ccstatusline, pinned to an upstream SHA documented in `src/vendor/VENDOR.md` along with the exact local modifications. Don't refactor these files; when syncing upstream, update the SHA and re-diff.

### Skills

`skills/checkpoint/SKILL.md` and `skills/worktree/SKILL.md` are the model-facing docs for the two CLIs. If you change CLI verbs, flags, or semantics in `checkpoint-cli.ts` / `worktrees.ts`, update the corresponding SKILL.md (and README) in the same change — the skill text is what future Claude sessions actually follow.

## Codex package

Same shape as the Claude plugin (bash shims in `bin/` exec `src/*.ts`; hooks in `hooks/hooks.json`; skills in `skills/`). Codex 0.160 facts that drive the design — verified in the `openai/codex` source, pinned in `src/__tests__/fixtures/native-0.160.0/protocol.json`:

- **Identity:** every hook's `session_id` is the ROOT thread of the agent tree; a child's hooks add `agent_id`, which is the child's own thread id. A hook's thread is `agent_id ?? session_id`. No hook carries a thread or account id field. Tool shells get `CODEX_THREAD_ID`.
- **Readings:** `src/rollout.ts` reads the hook's `transcript_path` (the thread's rollout): first line `session_meta` (`id`, `parent_thread_id`, `creator_account_id`); every response appends `token_count` with context usage AND the default rate-limit bucket. Only a compaction invalidates context, never a turn start. `src/refresh.ts` (detached, self-gated at 60 s) adds the native account read via the app-server control socket into one account record.
- **Output:** Stop/SubagentStop can only `decision: block` (SubagentStop re-opens the *child*); SessionStart/UserPromptSubmit/PreToolUse/SubagentStart take `additionalContext`; compaction hooks cannot reach the model. Hook handlers run concurrently — `CodexStore.update` locks read-merge-write.
- **Delivery:** no in-session cron, so `src/service.ts watch` (self-launched at a turn end with pending work or by a wake-registering save; singleton lock + heartbeat; exits when idle; prunes state) queues `[pacekeeper-keepalive] ping` / `[pacekeeper-resume] <id>` with `thread/queue/add`, which Codex starts when the thread is idle. Keepalive is a prompt-level contract like Claude's: the UserPromptSubmit hook injects the reply-`pong`-no-tools guidance; a non-exact reply is recorded for doctor, not fatal.
- **Checkpoints and handoffs** follow Claude semantics (any session may save/resume a lane; `resume` archives; handoffs keyed by `agent_id`). The checkpoint CLI registers the post-reset wake itself; when the model runs it inside Codex's workspace-write sandbox (`~/.cache` read-only), the Stop hook registers it from the saved checkpoint instead, only if its account and reset match what the hook observed.
- Tests: `CODEX_PACEKEEPER_NO_SERVICE=1` keeps a bin-level run from launching the service (runTick never launches it; only the entrypoint does). `keepalive-e2e.test.ts` drives the real transport against a fake WebSocket control socket.

## Releasing

Version lives in **both** `plugins/cc-pacekeeper/.claude-plugin/plugin.json` and `plugins/cc-pacekeeper/package.json`; keep them in sync, update `CHANGELOG.md`, and mirror the `vX.Y.Z: summary` commit-message style used in history.
