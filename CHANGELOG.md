# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.11.1]

### Fixed

- **`claude -p` and SDK runs no longer hang on the keepalive waiter.** With a
  checkpoint pending, the plugin had Claude start its idle waiter at the end of
  the turn, and Claude Code keeps such a run open until its background commands
  exit. Each time the waiter ended, a keepalive turn started the next one, so
  the run could go on for hours, with the keepalive reply as its last result.
  Keepalive now stays off where Claude Code marks the session unattended
  (`CLAUDE_CODE_SESSION_ATTENDED=0`). Terminal and desktop app sessions keep it.

## [0.11.0]

### Added

- **`/clear` hand-off.** A `SessionEnd` hook records a `/clear`; the next
  `SessionStart` (source `clear`) of the same Claude Code process tells the
  fresh session to run `resume` for the checkpoint the cleared session saved.
  It needs `CLAUDE_PID`; a session that saved nothing, or a start without it,
  gets the usual banner, never another session's checkpoint. Config: `checkpoint.resume_after_clear` (default true).
- **`checkpoint.resume_mode`** (`compact`, the default, or `clear`). In `clear`
  mode the critical-context directive has Claude finish the step in progress,
  save again and tell you the checkpoint is ready to `/clear`.
- **Template sections.** `save` asks for Constraints and Decisions, and for what
  each open step depends on. In a six-cycle test this template and skill text
  scored 80 of 84 facts against 73 for the previous ones (one run); two skill
  sentences were changed afterwards.

### Changed

- `resume` and `peek` print at most `checkpoint.resume_budget_chars` characters
  (default 25,000, at most 28,000), keeping Goal, Next, In flight and Open
  questions (cut from their ends only if they alone exceed the budget), then
  Constraints, Decisions, the newest Status lines and the rest, each keeping its
  start, and naming what was left out. Behaviour change: a checkpoint over 25,000
  characters is no longer printed whole; the file is the full text.
- The checkpoint re-injected after a compaction is shortened by section instead
  of cut at 8,000 characters, so Next and the step in flight survive.
- No hook injection exceeds 10,000 characters; text over 9,950 is cut at a line
  break or space and marked.
- Fixed: a branch named `4821`, `true` or `null` crashed list, save, resume and
  peek; such names are now quoted when written and read back as text.
- `resume` prints the path the checkpoint was moved to on its `File:` line.
- Fixed: an exact lane name wins over a list index in `resume`, `peek` and
  `discard`, so a lane named `2` or `4821` is found instead of resuming the
  second checkpoint or reporting an index out of range. Bare `discard` still
  takes the newest.
- `resume` that cannot archive the checkpoint now still prints it, says it is
  still active, and exits non-zero.
- The startup banner's `Goal:` line is cut at 300 characters, so a long goal
  no longer pushes out the line telling you to run `resume`.
- The checkpoint skill's save rules (do not connect what the session did not
  connect; mark only what no tool result showed as unverified).

## [0.10.2]

### Fixed

- **Context meter follows Claude Code's 400K auto default.** Since Claude Code
  2.1.334, sessions on current native-1M models (Fable, Sonnet 5 and later,
  Haiku 5.5, Opus 4.7 and later) compact near 400K by default (about 367K), not
  near 1M. ctx% was still measured against about 967K, so it read about 38%
  when compaction was due and no context threshold fired. It is now measured
  against about 367K for those models. A session seen past 400K tokens without
  a compaction is on a larger window (the 400K default is still rolling out,
  and resumed conversations past 400K, scheduled tasks and older Claude Code
  versions run at 1M), so it switches to about 967K until its next compaction.
  Behaviour change: such a session, with no size saved, gets the context
  critical directive and one context auto-save early (at about 330K, 90% of
  367K) before it switches; this can happen once per compaction cycle. The
  tick that switches adds one line saying context passed 400K, ctx is now
  measured against about 967K, and the earlier critical notice no longer
  applies. Setting a window yourself avoids it: `/autocompact 1M` and
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW=1M` change where Claude Code itself
  compacts (the env var applies to every model and overrides the command, the
  flag and the settings), and pacekeeper then measures against it.
- **An interrupted session no longer reads 0%.** On resume Claude Code writes
  a `<synthetic>` "No response requested." assistant row with all-zero usage.
  It was taken as the newest reading, so ctx showed 0% on a model that does not
  exist, could re-fire the critical directive and clear the 400K memory. Such
  rows are now skipped; the last real reading stands.
- The window-switch note is held until a tick that is not a `Stop` (a Stop that
  carries context re-opens the turn), and only says an earlier critical notice
  no longer applies when one was sent.
- A subagent contract with no usage data no longer starts with an empty
  `[pacekeeper]` line.
- **Subagents are no longer paused on the parent's context.** A subagent
  hook's `transcript_path` is the parent's, so its context percentage was the
  parent's: at 340K on a 1M model every subagent tool call said to return
  `PAUSED-BUDGET`. Subagent ticks and the SubagentStart contract now carry no
  context reading (their status line no longer shows `ctx`); the 5-hour and
  weekly meters still pause them.
- **Sizes saved by `/autocompact` are read.** Claude Code saves them per model
  under `modelSettings`; they were ignored. They are now read from the
  project-local, project and user settings files, in that order: the first file
  that names the model or sets a size for all models decides, and in one file
  the model's entry wins, `"auto"` included. Managed settings are not read.
- **A saved or env window is measured where Claude Code compacts, about 33K
  below it.** `/autocompact 1M` reads 100% at about 967K, not 1M. The 33K is
  documented for 400K and 1M windows and seen live at 100K (compaction near
  67K) and 200K (about 167K).
- **Defaults under 1M.** Sonnet 4.6, Opus 4.6 (without extended context) and
  native-1M models held at 200K (`CLAUDE_CODE_DISABLE_1M_CONTEXT=1`, or a
  window the hook reports at 200K, which is assumed to behave the same) compact
  33K early, so they are measured against about 167K. Every other model
  compacts at its full window and is measured against that. With
  auto-compaction off the full window is used.
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` accepts `k`/`M` suffixes as Claude Code
  does (`1M`, `500k`; `1M` used to be read as 100K), and a value that is not a
  size is ignored instead of being read as the 100K minimum.
- `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is honoured: compaction at that percentage
  of the window minus 20K when that is earlier (the 20K is inferred from live
  runs, not documented), and a 1M default window on native-1M models, except in
  a cloud session (`CLAUDE_CODE_REMOTE`), where it applies to the 400K default.
  It has no effect on a model that compacts at its full limit.
- **Auto-compaction off is detected the way Claude Code defines it.**
  `autoCompactEnabled` is read from the project-local, project and user
  settings (it was the user file only), and `DISABLE_AUTO_COMPACT` and
  `DISABLE_COMPACT` take `1`, `true`, `yes` or `on` in any casing.
- **`settings.local.json` is read at the repository root**, where Claude Code
  keeps it since 2.1.211 (the main checkout's root in a linked worktree), as
  well as in the starting directory. Found by looking for `.git`, without
  running git.

### Changed

- `doctor` lists the saved auto-compact windows it finds, with their files and
  the size that applies (clamped; model ids that can match, aliases such as `opus` hidden), and what a hook
  cannot see (the `--autocompact` flag, managed and server-managed settings, a
  `--settings` file). `CLAUDE_CODE_AUTO_COMPACT_WINDOW` changes where Claude
  Code itself compacts, for every model, and pacekeeper follows it.

## [0.10.1]

### Changed

- **Keepalive no longer uses a cron job.** A recurring cron fires on the clock,
  so it also fired while you were working, and the only way to drop those pings
  was a `UserPromptSubmit` block. Claude Code always shows a block, and the
  desktop app pushes "A hook blocked your prompt" to every device, about twice
  an hour per session. Keepalive is now an idle-gated background waiter
  (`bin/pacekeeper-idle-wait`): Claude starts it as a background Bash task, it
  exits only after `keepalive.interval_min` minutes with no activity, and its
  completion notification wakes the session for one keepalive turn, which
  restarts it. It cannot fire while you work, so nothing is blocked, and there
  is no cron start-time jitter. Background Bash works in both the CLI and the
  desktop app (plugin monitors do not start in the app).
- `pacekeeper-approve` now also runs on `Bash` and auto-approves only the exact
  waiter command (background, plugin path, well-formed session id, the exact
  instructed description). Recurring
  keepalive `CronCreate` calls are no longer auto-approved.
- A legacy recurring keepalive cron is deleted on the next turn end. One-shot
  marker crons (the near-reset bridge's safety net) are left alone.
- The wake is recognised by the waiter's description or, if Claude reworded
  it, by the waiter's own output. Otherwise a reworded description would turn
  every wake into user activity, and keepalive would never give up while you
  are away.
- The waiter counts subagent activity, so a long foreground subagent run does
  not read as idle. Its lifetime cap applies only before the session's first
  hook event, so a long stretch of work never ends it with a wake.
- A keepalive prompt that still arrives while you are active (a legacy cron, a
  bridge one-shot) is answered with one word instead of blocked.

- **ctx% uses the context window Claude Code reports.** Tool and Stop hooks
  carry `context_window.context_window_size` on Claude Code 2.1.345+. It
  reflects entitlement and provider, so a 1M-capable model running at 200K
  (no 1M entitlement, Bedrock/Vertex) is no longer measured against ~967K. The
  value is remembered per session and model for `UserPromptSubmit`, which
  carries none, and saves the models-API lookup.
- **Keepalive stays off on a 5-minute prompt cache.** The configured TTL is read
  the way Claude Code resolves it (`FORCE_PROMPT_CACHING_5M`,
  `CLAUDE_CODE_PROMPT_CACHE_TTL`, the `promptCacheTtl` setting,
  `ENABLE_PROMPT_CACHING_1H`); with 5 minutes or `DISABLE_PROMPT_CACHING`, no
  waiter starts, since a ping every 30 minutes cannot keep that cache warm.

### Added

- `doctor` reports keepalive waiters: live, stale, and whether one runs for the
  current session.
- `doctor` reports the prompt-cache TTL and its source, and explains how
  Claude Code's idle compaction (on by default) and keepalive interact: pings
  every ~30 minutes likely keep idle compaction, which needs about an hour idle,
  from running.

### Removed

- The rotating "ping suppressed" block reasons and `emitBlock`.

## [0.10.0]

The Claude plugin is unchanged in this release.

### Added

- **Codex package (opt-in, experimental), `plugins/codex-pacekeeper/`.** Pacing for Codex CLI
  0.160 sessions on a ChatGPT subscription, installed from this repository's
  Codex marketplace entry. It mirrors the Claude plugin: the status line with
  time, session age, context, five-hour and weekly meters; warn/critical
  directives once per level; context auto-save; five-hour auto-renewal with a
  post-reset wake; the near-reset bridge; checkpoint lanes with the goal lock;
  subagent budget contracts and handoffs; need-based cache keepalive; worktree
  helpers; and `doctor`. Readings come from the session rollout; keepalive and
  the reset wake are delivered by a small self-starting background service
  through Codex's local control socket. Live-tested on Codex 0.164.0 (Linux):
  handoffs and keepalive delivery pass; see `docs/codex-acceptance.md` for the
  results and what still needs a live Codex check, and the README for what is
  not ported.

## [0.9.2]

### Added

- Plugin-root `README.md` for the directory listing (what it does, requirements, what
  runs locally, credentials), plus `displayName` and `keywords` in `plugin.json`.

### Fixed

- Hook commands now quote `${CLAUDE_PLUGIN_ROOT}`, so an install path containing a
  space no longer splits the command (flagged by `claude plugin validate`).

## [0.9.1]

Directory-submission readiness.

### Added

- Plugin icon (`.claude-plugin/icon.svg`) and a marketplace `description`.
- README **Credentials** section: which credential the plugin reads, the only host it
  is sent to, and what is cached.

## [0.9.0]

The context meter now follows Claude Code's own compaction point — including the 200K
hold under `CLAUDE_CODE_DISABLE_1M_CONTEXT` — and an in-session compaction re-orients
Claude from the checkpoint it saved.

### Added

- **Goal lock.** `save` carries a lane's `## Goal` forward verbatim: a save whose Goal
  differs from the lane's current goal (its newest active-or-resumed checkpoint within
  `checkpoint.stale_after_days`) is refused with both goals printed, unless
  `--goal-changed` is passed, in which case the file records `goal_changed: true` and
  `list` shows it. Observed live: 15 saves in one lane over 16 hours rewrote the Goal
  five times and accreted progress notes into it — each rewrite authored from a summary
  plus the previous checkpoint. Legacy bodies without a Goal section are never refused —
  and because such a save supersedes the lane's anchor, it also dissolves the lock for that
  lane until the next save with a Goal section sets a new one.

### Fixed

- **A save from a linked worktree landed in the main checkout's lane.** The checkpoint
  is written at the main repo root, and the lane was derived from that root's branch —
  so every worktree session saved into lane `main`. The lane now follows the worktree's
  own branch (the goal-lock anchor uses the same lane, so repeat saves still match).
- **Post-compaction tick, first live run.** Two fixes from the first real `/compact` on
  the branch: the tick now looks for checkpoints at the main repo root (where the CLI
  anchors them) instead of the hook's worktree cwd, and on a compact `SessionStart` it
  treats the context as unknown until the `compact_boundary` line is the newest transcript
  entry — Claude Code fires the hook before flushing that line — and disarms the ctx
  auto-save explicitly.
- **Checkpoints were saved without a session id or context meter.** The skill named
  `$CLAUDE_SESSION_ID` and `$CLAUDE_TRANSCRIPT_PATH`, neither of which exists in the
  Bash tool (every checkpoint on disk had `session_id:` blank and no `context_pct`).
  The skill now passes `CLAUDE_CODE_SESSION_ID`, which Claude Code does export, and
  `save` finds the transcript from the id. `doctor` reports whether the id is visible.
- **Frontmatter parser: an empty scalar (`session_id:`) now reads as `''`, not `{}`.**
- **ctx% was ~20% high on 1M-window models.** The denominator was ccstatusline's
  0.8 × window; Claude Code compacts 1M-window models at ~967K and other models at
  their full window (`CLAUDE_CODE_AUTO_COMPACT_WINDOW` / the `autoCompactWindow`
  setting override both). Observed live: three consecutive sessions each read
  `ctx 91–95%` at a real ~760K, fired the critical auto-save, and were restarted
  fresh — ~200K of usable context and the whole conversation discarded per cycle,
  with a one-page checkpoint as the only carrier. ctx% now reads 100% exactly when
  compaction is due (`autoCompactWindow()` in `ctx-tokens.ts`; `doctor` reports
  the source).
- **First tick after compaction no longer reports the discarded conversation's
  size.** `readContextTokens` recognizes Claude Code's `compact_boundary` transcript
  entry and reports its `postTokens` until the next assistant turn.
- **Wake prompt with nothing pending** now ends in one word instead of asking for a
  `resume` that has nothing to consume (Claude Code 2.1.234+ continues a session at
  usage-limit reset on its own, so the wake can arrive second).

### Changed

- **SessionStart with `source: "compact"` injects the body of the newest checkpoint
  saved this session — active or already archived — plus pending handoffs.** The
  compaction summary is lossy; the checkpoint is the record for goal, constraints
  and next step. Previously only an *active* checkpoint got a one-line pointer, and
  a checkpoint resumed in-session is archived, so post-compaction orientation was
  usually empty. The newest checkpoint is scoped to this session when the save
  recorded a session id, and never a discarded one. Without a checkpoint this
  session, Claude is asked to restate the goal and next step and save one at the
  next natural break.
- **The ctx-critical directive now says not to start a new session** for a full
  context; compaction plus re-injection is the designed path. With auto-compaction
  off (`DISABLE_AUTO_COMPACT` / `autoCompactEnabled: false`) it says the opposite:
  start a fresh session from the checkpoint before the limit.
- **Keepalive dedup reads the Stop hook's `session_crons`** (the harness's own cron
  registry) when present, falling back to the transcript scan on older Claude Code.

### Removed

- **The PreCompact hook.** Per the hooks reference it cannot inject context
  (`systemMessage` discarded; no `additionalContext`), its only power is blocking
  compaction, and nothing can run between it and the summary. Its checkpoint nudge
  never reached Claude.

## [0.8.2]

One fix: a `Stop`-hook directive no longer runs the turn into Claude Code's
continuation cap.

### Fixed

- **`Stop`/`SubagentStop` directives no longer loop until the harness force-ends the
  turn.** A directive injected via `additionalContext` on a `Stop` hook re-opens the
  turn under the same continuation cap as `decision: "block"`. The plugin never read the
  `stop_hook_active` input, so once a directive fired, Claude would read it, try to end
  the turn, get continued, and repeat — up to the harness's limit, which then overrode
  with "A hook blocked the turn from ending N consecutive times." Observed re-firing on a
  ~30-minute cadence across an idle overnight session. The hook now reads
  `stop_hook_active` and stays silent on any `Stop`/`SubagentStop` that fires only
  because a prior directive re-opened the turn, bounding the churn at one continuation.
  (The plugin's once-per-block directives already self-suppress across ticks; a
  regression test now locks that in as defense in depth.)

## [0.8.1]

Two in-session fixes: the "limits remain elevated" checkpoint reminder no longer loops,
and stepping away now routes replies to the user's channel without needing a limit to
escalate first.

### Fixed

- **Escalation reminder fires once per severity level, not on a timer.** The "consider
  saving a checkpoint" directive previously re-injected every `debounce_seconds` for as
  long as a meter sat at warn/critical — noise in an attended session, and a
  context/quota-burning loop in an unattended one (Claude saves, the turn ends, the meter
  is still elevated, it saves again). It now fires once when a meter crosses into a level
  and again only on crossing to a strictly higher level, then stays silent until the
  block/window rolls over. Applied to both emitters (`directiveIfEscalated` on
  UserPromptSubmit/PreToolUse and the Stop-hook nudge), which share one coverage marker.
- A checkpoint saved in the current block/window also covers its level: if you (or Claude)
  already saved at the warn band, the warn reminder stays silent — but a later climb to
  critical still fires. Coverage is derived from the checkpoint's stored `meters` %
  (`levelForMeter`), and only counts checkpoints from the current window.

### Added

- **Standing away-routing directive** (`awayRoutingDirective`, `src/channels.ts`): when
  presence is `afk`, Claude is told once per away episode to route *substantive* replies
  to the preferred channel — for that reply and every subsequent reply until the user is
  detected back — deciding for itself when a reply is worth interrupting for. Decoupled
  from limit-escalation and pending-work (the pre-existing `awayDirective` report path is
  unchanged). The marker clears on an explicit `online` transition; `unknown` never clears
  it (`isOnline()` in `src/presence.ts`).

### Notes

- Auto-save (`auto.five_hour_pct`) is untouched — the reminder change softens only the
  courtesy nudge below the cliff, not the cliff-protection.
- Still channel-agnostic: the routing directive passes `preferred`/`target` through
  verbatim and names no channel; the no-channel-name test is extended to cover it.

## [0.8.0]

Away notifications: when the user steps away mid-run and a limit escalates, Claude is
told to reach them on their own channel.

### Added

- `src/channels.ts` — away-notification and channel-onboarding directives.
- `channels` config block: `preferred` (the user's own labels), `target`, `asked`.
- SessionStart onboarding: with no channel recorded, Claude asks once — offering the
  channels it can actually see as loaded MCP tools — and saves the answer.
- Stop-hook away notification, fired only when presence says `afk`, work is pending, and
  a meter has escalated.

### Notes

- **The plugin is channel-agnostic and names no channel anywhere.** Users configure
  different channels, so an enumerated list would be wrong for most of them. `preferred`
  and `target` are opaque strings stored and handed back verbatim; Claude resolves them
  at send time against whatever tools are actually loaded, since the plugin cannot see
  the tool list and Claude can. A test asserts no channel name appears in plugin output.
- Onboarding fires at SessionStart, not Stop — Stop fires every turn-end, so the question
  would repeat all session. The `asked` flag stops it, so declining is remembered.
- Notifications are gated on pending work, batched into one message per turn, and never
  triggered by a `stale` meter reading (a last-known value from an ended block).

## [0.7.1]

Presence sampling moves from the PostToolUse refresh child to a declared plugin monitor.

### Fixed

- **v0.7.0 could not observe a departure.** Sampling ran in a hook-spawned child, and
  hooks fire only while a session is active — so the moment the user walked away,
  sampling stopped. Structural, not a tuning problem.

### Changed

- `src/presence-watch.ts` plus `monitors/monitors.json`: Claude Code starts the watcher
  automatically for the session lifetime and delivers each stdout line as a notification.
  No daemon, no systemd unit, no lifecycle to manage.
- Emits one line per transition, never a heartbeat — each line costs a turn.
- Cross-session dedup via `presence-state.json`: presence is a property of the machine,
  so N sessions must not produce N notifications for one departure. Only the watcher that
  records a transition announces it.
- Removed the refresh-child sampling and the log-only JSONL, both superseded.

### Notes

- Monitors are an **experimental** plugin component; the manifest schema may change.
- Monitor commands cannot read `${user_config.*}`, so the script loads config itself.

## [0.7.0]

Proactive presence detection, in log-only mode. Nothing consumes the verdict yet — this
release exists to validate the detection against real usage before it is allowed to gate
any behavior.

### Added

- `src/presence.ts` — proactive AFK detection. Until now, absence was only knowable
  retroactively, from the gap between two hook events once the user returned. Four Linux
  probes (tmux client activity, controlling-tty atime, SSH logins via `who`, systemd
  `IdleHint`) are fused by a priority ladder into `online` / `afk` / `unknown`.
- `presence` config block: `enabled`, `idle_minutes`, and per-probe toggles.
- `doctor` reports which probes this machine offers and the current fused verdict.
- Sampling runs in the already-detached PostToolUse refresh child, so the probe
  subprocesses add no hook latency. Samples append to
  `~/.cache/cc-pacekeeper/presence-log.jsonl` with the per-probe breakdown, so a wrong
  verdict is diagnosable after the fact.

### Notes

- **Presence requires attachment plus recent activity, never mere connection existence.**
  A live SSH socket is the most tempting signal and the one that lies: it lingers for
  minutes after a laptop closes. A detached tmux session under a live SSH connection
  therefore votes neither `online` nor `afk`.
- **An unavailable probe never votes `afk`.** Degradation fails toward "assume present",
  because a false `afk` would reroute output away from a user who is sitting there
  watching — worse than a missed notification. All probes unavailable yields `unknown`.
- Linux-only by design; macOS support is deferred for lack of a test environment. On
  other platforms every probe reports `unavailable` and detection falls back to the
  existing hook-gap behavior.
## [0.6.1]

### Changed

- **Keepalive "ping suppressed" block reason now rotates.** When a keepalive ping races with active use, `tick.ts` blocks it hook-side; Claude Code renders that as an unavoidable yellow `UserPromptSubmit operation blocked by hook` banner the plugin cannot restyle. The reason is the only lever, and the single terse string (`keepalive ping suppressed — user active`) read like an error. It now draws from `PING_SUPPRESSED_REASONS` — dry, plainly-intentional one-liners — via a pure, clock-derived rotation (`Math.floor(now / 60_000) % len`), so it varies ping-to-ping while the suppression path still mutates no state. Every reason keeps the `[pacekeeper]` marker and none start with the keepalive marker, so the prompt-start marker gates are unaffected.

## [0.6.0]

Hardening release: injection-proof cron auto-approval, macOS bug fixes, CI, richer doctor.

### Security

- **Cron auto-approval validates the full payload, not marker presence** — previously any `CronCreate` whose prompt merely *contained* a pacekeeper marker was auto-approved, so untrusted content the agent ingests could get an attacker-authored scheduled job approved without a prompt. Now keepalive creates must match the exact template (recurring, two-fixed-minute cron, marker at prompt start, length-capped) and wake one-shots must pin minute/hour/day-of-month/month with the resume marker as prompt prefix. `CronDelete` is id-scoped to jobs the plugin itself scheduled (recovered from the transcript); the old "unrecoverable id → approve blind" branch is removed. Everything non-matching falls through to the normal permission prompt — the hook never denies.

### Fixed

- **macOS: three latent production bugs** — the background usage refresh never ran (`setsid` doesn't exist on macOS; now `nohup`), live-session counting always reported zero (`/proc` liveness; now signal-0), and a symlinked `/tmp` could evade the checkpoint unsafe-directory refusal (realpath both sides). The full test suite is now green on macOS, enforced by new GitHub Actions CI (ubuntu + macos).

### Added

- **Doctor self-diagnosis grows**: recorded hook crashes (entrypoints now leave breadcrumbs in `~/.cache/cc-pacekeeper/crash-log.json`), plugin version skew (installed vs running copy — "restart to apply" detection), usage-cache format-drift detection, and an optional `--transcript <path>` probe validating transcript-shape assumptions.

### Changed

- **Keepalive is now need-based** (`keepalive.require_pending`, default `true`): the idle cache-warming cron is only scheduled when something is actually pending — an active checkpoint lane or a paused subagent handoff. Set `require_pending: false` to restore the previous always-on behavior.
- **Upgrading with an existing keepalive job**: keepalive pings are now recognized only when the marker is at the START of the scheduled prompt. If a pre-upgrade recurring job put the marker mid-prompt, its pings will stop being suppressed — `CronDelete` the old job and let the plugin reschedule it.

## [0.5.0]

Runs-for-every-user release: portability + self-diagnosis.

### Added
- **macOS support**: OAuth credentials are now also read from the macOS
  Keychain (service `Claude Code-credentials`) — 5h/weekly meters previously
  never worked on macOS. First access may show a Keychain prompt for `bun`;
  choose "Always Allow".
- **Self-diagnosis**: when usage meters are unavailable, the reason is
  injected once per session instead of silently omitting them. New
  `pacekeeper-checkpoint doctor [--network]` verb checks runtime,
  credentials, caches, config validity, and the context-window override.
- **Graceful degradation**: hook shims no-op cleanly (with an install hint)
  when Bun is missing instead of erroring on every event.

### Fixed
- **Model tracking**: shared model-family table (opus/sonnet/haiku/fable/
  mythos) behind the weekly arbitrage nudge; `ANTHROPIC_API_KEY` fallback
  for per-model context-window fetches; sidechain transcript rows no longer
  skew ctx%; model-info entries re-verified after 30 days; usage cache
  token-hash checked at SessionStart so a switched account doesn't show the
  previous account's meters.

## [0.4.4]

### Fixed
- **Subagent burn attribution resets on block rollover.** `agentBurnPct` was
  a session-lifetime sum, so `agents ~N%` kept describing the previous block
  (observed live: "agents ~54%" at 5h 3%). The accumulator is now keyed to
  the block and restarts on rollover; display is gated on the key matching.
- **Legacy checkpoint nudge silenced after the auto-renewal fires.** Once the
  auto directive saved this block's checkpoint, the ask-style "consider
  saving" warn/critical nudges for the 5h meter (tick and end-of-turn) were
  contradictory noise; they are now suppressed for the rest of the block.
- **5h meter no longer vanishes after rollover (roadmap #9).** When the
  cached reset time is past but no fresh data has landed, the line now shows
  `5h rolled over (was N%, awaiting fresh data)` instead of dropping the
  field for however long the fetch lags. The stale reading is display-only:
  auto-renewal, subagent pause points, and burn deltas all ignore it.

## [0.4.3]

### Fixed
- **Auto-renewal no longer re-fires on resetsAt jitter.** The once-per-block
  idempotency compared the exact resetsAt ISO string, but the usage API
  jitters the same block's reset time at sub-second precision between
  fetches — observed live as six duplicate directives in one block. The key
  is now resetsAt rounded to the minute.

## [0.4.2]

### Fixed
- **No more doubled frontmatter in handoff files.** The budget contract now
  tells the pausing agent to pipe only the body sections on stdin (and pass
  `--agent-type`) — the CLI adds frontmatter itself, but the old wording
  ("frontmatter agent_id/…") led agents to write their own frontmatter into
  the body, producing files with two frontmatter blocks (observed live).

## [0.4.1]

### Fixed
- **Subagent handoff writes actually work.** The budget contract and pause
  directive now embed the absolute path to the checkpoint CLI
  (`$CLAUDE_PLUGIN_ROOT/bin/pacekeeper-checkpoint`) instead of the bare
  `pacekeeper-checkpoint` shim name: the PATH shim is not visible inside a
  subagent's Bash (verified live), so a pausing agent could not write its
  handoff — and the bare name sent it filesystem-hunting for the binary,
  which the permission classifier denies. The text now also says "do not
  search the filesystem for the command".

## [0.4.0]

### Added
- **Budget-aware subagent trees.** Hook state is now keyed per agent
  (`session:agent_id`), so subagents at any nesting depth get their own meter
  ticks instead of being starved by the main thread's debounce. On
  `SubagentStart` each spawned agent receives a budget contract with a
  spawn-relative pause point (`min(max(subagent_pause_pct, spawn%+5),
  five_hour_pct)` — an agent spawned late in the block still gets working
  room): at that point it finishes the current small step, writes a handoff
  file, and returns `PAUSED-BUDGET <agent_id>`. A cascade clause makes a
  parent record (not re-attempt) a paused child's work. Subagent `PreToolUse`
  gets a compact `5h X% · pause at P%` tick line.
- **Handoff registry.** Paused-agent handoffs live in
  `.claude-checkpoints/handoffs/<agent_id>.md` (files are the registry). New
  CLI verbs: `handoffs list`, `handoffs write <agent_id>`,
  `handoffs archive <agent_id>` — never raw `mv`. The SessionStart banner and
  auto-wake orientation list pending handoffs; `SubagentStop` notes when the
  finishing agent left one.
- **Burn accounting.** `SubagentStop` accumulates each agent's 5h-block burn
  delta into the main session; the heartbeat line shows `agents ~N%`
  (approximate — parallel deltas overlap).
- **Autonomous block renewal (full auto).** When the 5h block crosses
  `auto.five_hour_pct` (default 85), the tick fires once per block: save a
  checkpoint NOW without asking (with `--wake-at`/`--wake-prompt`), schedule a
  one-shot `[pacekeeper-resume]` cron at reset + `auto.wake_delay_min`, and
  keep to small steps until renewal. The directive opens with a precedence
  line so it beats the keepalive "single word" instruction when fired from a
  keepalive turn, and it takes precedence over the bridge directive.
  Resume-marker `CronCreate` is auto-approved on the main thread only.
- **Auto-wake orientation.** A `[pacekeeper-resume]` prompt is a real work
  trigger (never suppressed): it injects fresh meters, active lanes, pending
  handoffs, and instructions to `resume` the checkpoint (consuming/archiving
  it even in-session) and re-dispatch + archive handoffs.
- **Context auto-save with crossing-based re-arm.** At ctx critical the tick
  directs an immediate no-asking checkpoint save, once per climb: it re-arms
  only after a later tick sees ctx back below warn (compaction happened). When
  5h and ctx would both fire on one tick, a single combined directive is
  emitted (one save covers both; only the 5h path arms a wake).
- **Dispatch advisory.** `PreToolUse` on `Agent`/`Task` at 5h warn+ adds a
  one-line caution (advisory only — never denies).
- Checkpoint frontmatter gains optional `wake_at`/`wake_prompt`; `resume`
  prints re-arm guidance when `wake_at` is still in the future.
- Config: new `auto` block (`enabled`, `five_hour_pct`, `subagent_pause_pct`,
  `wake_delay_min`), upgraded into existing configs automatically.
- Hooks: `SubagentStart` + `SubagentStop` wired to the tick.

### Changed
- `scanKeepaliveState` generalized to `scanMarkerCreates(transcript, marker)`
  (keepalive keeps a thin wrapper; behavior unchanged) so the resume marker
  reuses the same create→result→delete correlation.

### Known limitations
- `transcript_path` inside subagent hook calls was runtime-verified to be the
  *parent's* transcript (same session file), so subagent tick lines and the
  contract deliberately omit any per-agent context-window clause.
- `PreCompact` supports only `decision:"block"` — the existing
  `precompact.ts` `additionalContext` injection is not delivered by the
  harness. It is left in place; the ctx auto-save on normal ticks (above) is
  the effective replacement.

## [0.3.0]

### Added
- **Named, lane-aware checkpoints.** Checkpoints are organized into parallel
  "lanes" keyed by a name — defaulting to the sanitized current git branch
  (`save --name <slug>` overrides). Saving supersedes only the prior active
  checkpoint in the *same* lane; other lanes stay active, so multiple efforts
  (including across git worktrees) keep independent resumable checkpoints.
  Legacy checkpoints without a `name` derive their lane from `git_branch`.
- `resume`, `peek`, and `discard` accept a lane name or a numeric index;
  selectors are sanitized, so raw branch names match their lane. Bare `resume`
  with multiple active lanes lists them and asks — nothing is archived until a
  specific lane is chosen.
- `peek <name|N>` — print a lane's body without archiving or mutating it.
- `resume --worktree` — re-enters the checkpoint's recorded worktree, or
  creates one for its `git_branch` under `.worktrees/` at the repo root.
- Resuming stamps `resumed_at` and (with `--session-id`) `resumed_by_session`
  into the archived frontmatter.
- `cleanup` is lane-aware: the newest active per lane is never marked stale.
- The SessionStart banner lists each active lane (name · branch · age · goal)
  when several exist, instead of "newest + N additional".

## [0.2.6]

### Fixed
- **Keepalive jobs no longer accumulate across `/clear`.** Recurring keepalive
  cron jobs live in the CLI process and survive `/clear`, while the
  transcript-based pending scan and the per-session directive debounce both
  reset — so orphaned jobs kept firing alongside a freshly armed one (observed
  live as three overlapping schedules). The schedule directive now instructs a
  CronList-first check: skip creation when a marker job already exists, and
  delete extras, making dedupe self-healing regardless of hook-side state.
- Directive steers cron syntax to fixed minute marks: a `*/N` minute step
  fires at minutes 0/29/58, not every N minutes (observed live as a
  `*/29 * * * *` job).

## [0.2.5]

### Fixed
- **Give-up teardown now sticks.** After the `max_idle_hours` give-up deleted
  the recurring keepalive job, the teardown turn's own `Stop` saw no pending
  job and immediately re-emitted the schedule directive, looping
  schedule → give-up → reschedule for as long as the user stayed away
  (caught in live validation of 0.2.4). The `Stop` branch now skips the
  directive while `keepalive.idleSince` shows idleness past `max_idle_hours`;
  the next real prompt clears the anchor and re-enables keepalive.
- Give-up guidance renders minutes instead of "idle over 0 hours" when the
  idle window is under an hour.

## [0.2.4]

### Changed
- **Keepalive schedules one recurring job per session instead of a one-shot
  chain.** The old design rescheduled a fresh one-shot from each ping; if
  Claude ignored the reschedule instruction the chain silently died, and if it
  ignored the *original* schedule directive, `Stop` re-emitted it every single
  turn forever. Claude now schedules a single `recurring: true` CronCreate once
  per session — nothing to reschedule, nothing to re-emit.
- **Pings are blocked hook-side while the user is active — zero context
  cost.** `pingGate` replaces `pingContinuation`: instead of asking Claude to
  decide (and spend a turn on) whether to continue, the hook itself returns a
  `block` decision when the idle gap is under threshold, so an active-user ping
  never reaches the model at all.
- **Directive emission is debounced hook-side.** The `Stop` branch now tracks
  `lastKeepaliveDirectiveAt` and only re-emits the schedule directive once per
  `interval_min`, so an ignored directive no longer costs context on every
  turn.

### Added
- `keepalive.max_idle_hours` config (default `12`): once a ping measures idle
  time beyond this, the guidance tells Claude to tear down the recurring job
  via `CronDelete` instead of continuing to ping indefinitely. Total idle is
  anchored to a persisted `idleSince` (cleared by the next real prompt) — each
  ping turn's own `Stop` bumps `lastEventAt`, so the raw gap alone could never
  accumulate past one interval.

## [0.2.3]

### Changed
- **Keepalive no longer churns the context on every turn.** The `Stop` hook used
  to emit the "schedule a keepalive" directive at every turn-end (there is no
  idle signal at `Stop` time), and every real prompt emitted a matching cancel —
  spamming context during active work. Redesigned: `Stop` now just ensures a
  chain exists *idempotently* (emits at most once per interval), the cancel path
  is gone, and the decision to continue or stop moves to **ping-fire time**,
  where `now − lastEventAt` is a real idle measurement. A ping replies and either
  reschedules (still idle) or stops (active again). Fixes the freshness window
  (was 10m regardless of a 30m interval, so pings always read as stale).

## [0.2.2]

### Fixed
- **Keepalive pings counted as user activity.** A keepalive ping arrives as a
  `UserPromptSubmit`, so the tick treated it as the user returning: it overwrote
  the idle-start time, surfaced a bogus "you were away" line, and emitted a
  cancel directive that fought the ping's own reschedule instruction. Pings
  carrying the `[pacekeeper-keepalive]` marker are now transparent to idle
  tracking — the tick short-circuits before touching session state and emits
  nothing, so the real idle-start (the last `Stop`) is preserved.

## [0.2.1]

### Fixed
- **AFK cache keepalive never scheduled.** The `Stop` hook — the only hook that
  fires when the session goes idle — did not invoke the keepalive logic, so the
  "schedule a keepalive one-shot" directive was never emitted (`UserPromptSubmit`
  only ever *cancels*). The keepalive appeared to "not fire" because nothing
  scheduled it. `Stop` now emits the schedule directive when idle.
- **Invalid local config silently discarded the entire config.** A single
  out-of-range value made schema validation fail and fall back to *all* defaults
  with no warning. `loadConfig` now logs the offending key(s) to stderr before
  falling back, so a one-value typo is visible.
- **Time-dependent test.** A threshold test hardcoded a wall-clock time and
  consulted the real clock indirectly, so it failed when run after that time of
  day. `computeSnapshot` now accepts an injectable `now`.

### Changed
- Keepalive `interval_min` default lowered from 50 to 30 minutes (more margin
  under the 1-hour subscription prompt-cache TTL).
- Pinned `@types/bun` from `latest` to a fixed version for reproducible installs.

### Added
- Demo GIF in the README showing the escalation, checkpoint, multi-session, and
  AFK-return behaviours.

## [0.2.0]

### Added
- Time & AFK awareness in the pacekeeper heartbeat.
- Cross-session budget awareness (surfaces when multiple live sessions share the
  same usage budget).
- Worktree-aware checkpoint anchoring and provenance.
- Worktree lifecycle skill.
- AFK cache keepalive, the 5-hour block-reset bridge, and weekly model-family
  arbitrage nudges.

## [0.1.1]

### Fixed
- Model-aware context window sizing.
- Dropped stale rate-limit readings.
- Populate the model-window cache on every tick; fixed a broken background
  refresh.
- Anchor checkpoints to the project root, never a transient directory.

## [0.1.0]

### Added
- Initial release: plugin scaffolding, hooks, the checkpoint skill, and tests.
- Injects context %, 5-hour block %, and weekly usage into Claude's context so
  it can self-pace, warn at thresholds, and offer resumable checkpoints.
