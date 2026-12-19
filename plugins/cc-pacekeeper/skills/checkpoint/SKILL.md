---
name: checkpoint
description: Save, resume, list, or clean up cc-pacekeeper checkpoint files. Use when limits are nearing, before context compaction, to preserve in-flight work for resumption in a fresh session, or to orient a new session from a previously saved checkpoint. To orient from or pick up a checkpoint, ALWAYS run the `resume` verb — never open/Read the .md file directly, because `resume` also archives it (marks it resumed and moves it to archive/) so a stale checkpoint isn't re-surfaced next session; reading the file skips that archival and leaves it dangling. Checkpoints live in the project's .claude-checkpoints/ and the user controls commit/ignore/delete via git.
---

# /cc-pacekeeper:checkpoint

Persistent resumable handoff files for cc-pacekeeper. All operations run via the shim `pacekeeper-checkpoint` (added to PATH while the plugin is enabled).

## Lanes

Checkpoints are organized into named **lanes** — parallel active checkpoints that don't supersede one another. A lane defaults to the sanitized current git branch name (lowercase, non-`[a-z0-9]` runs collapsed to `-`), or `default` outside a repo / on detached HEAD; from a linked worktree it is the *worktree's* branch, not the main checkout's, even though the file is written at the main repo root. Pass `--name <slug>` to `save` to pick a lane explicitly.

Saving into a lane only supersedes the *previous active checkpoint in that same lane* — actives in other lanes are left untouched. This is what lets you keep a checkpoint alive on `main` while iterating on a feature branch in a worktree, for instance.

Legacy checkpoints saved before lanes existed have no `name` in frontmatter; they're treated as belonging to the lane derived from their `git_branch` (or `default` if that's also absent) — never a hard error.

## Verbs

| Verb | When to use |
|---|---|
| `save --body-file <path> [--name <slug>] [--goal-changed]` | `save` with no input prints what to write. User wants to preserve current state. Limits nearing critical. When the context meter is at warn or critical (compaction is coming; after it runs, pacekeeper re-injects this checkpoint automatically). End of a working session. Lane defaults to the current branch. |
| `resume [name\|N] [--worktree]` | New session in a project that has active checkpoints. Bare `resume` picks the sole active lane, or lists all lanes and asks you to choose if there are several (nothing is archived in that case). `--worktree` re-enters (or creates) a worktree for the resumed checkpoint afterward. |
| `peek <name\|N>` | Preview a checkpoint's body without archiving or mutating anything — use when checking a lane before committing to resume it. |
| `list [--archived]` | User asks "what checkpoints do I have here?" or wants to choose a non-default lane to resume. Shows index, lane name, branch, worktree, age, and first Goal line. |
| `discard [name\|N] [--reason …]` | User says a checkpoint is no longer relevant; mark superseded without resuming. |
| `cleanup [--older-than Nd] [--apply]` | Periodic tidy, lane-aware: the newest checkpoint in each lane is never marked stale, even past the threshold. Dry-run first; only pass `--apply` after user confirms. |
| `handoffs list` | Show pending subagent budget-pause handoffs (agent_id, type, trigger, age). |
| `handoffs write <agent_id>` | Used by a paused subagent to write its handoff file (Goal / Done / Next / Files touched). |
| `handoffs archive <agent_id>` | After re-dispatching (or explicitly dropping) a paused handoff's work, archive it so it isn't re-surfaced. Never `mv` handoff files by hand. |
| `doctor [--network]` | User asks "is pacekeeper working?", meters are missing from the status line, or after install/upgrade. Prints ✓/⚠/✗ environment checks with fixes; `--network` also tries a live usage fetch. Pass `--transcript <current transcript path>` when you have it, to also validate transcript-format assumptions. |

## Auto-save (no asking)

When the 5-hour block crosses the configured auto buffer (`auto.five_hour_pct`, default 85) or context hits critical, the pacekeeper tick injects a directive to **save immediately without asking the user** — full-auto is the design. Follow it: compose the body and run `save` right away (with `--wake-at`/`--wake-prompt` when the directive supplies them), then keep to small steps until the block renews. The wake one-shot it schedules delivers a `[pacekeeper-resume]` prompt after reset; on that prompt, run `resume` (this consumes/archives the checkpoint even in-session) and re-dispatch any pending handoffs, archiving each once absorbed.

## Clear mode

`checkpoint.resume_mode` in the config is `compact` by default: at critical context you save, keep to small steps, and Claude Code compacts (pacekeeper re-injects the checkpoint afterwards). With `clear`, the critical-context directive instead asks you to save, finish only the step already in progress, save again with what changed, and tell the user the checkpoint is ready for `/clear`. Do exactly that: no new work after the second save, and say plainly that they can `/clear` now and the fresh session is told to resume it (with `checkpoint.resume_after_clear` off, tell them to run `resume` there).

## Handoffs

Paused-subagent handoff files live in `<project-root>/.claude-checkpoints/handoffs/` (archived ones in `handoffs/archive/`), named `<agent_id>.md`. A subagent that hits its budget pause point writes one and returns `PAUSED-BUDGET <agent_id>`. The files are the registry — always operate on them via the `handoffs` verbs above, never with raw file moves. The SessionStart banner and the auto-wake orientation both list pending handoffs so nothing dangles.

## Save flow

A checkpoint is the only thing a fresh session will know about this work. A save must be complete (everything still relevant is in it) and true (only what this session established).

Unsure what to write? Run `pacekeeper-checkpoint save --session-id "$CLAUDE_CODE_SESSION_ID"` with no input. It prints the markdown template and exits 2.

### What to record

The user's request, verbatim (the goal: set on the first save, then it is locked). Rules the user set. Choices and why; a reversed choice is a new item that names the one it replaced. Values in use. Approaches ruled out and why. Work, its status and what it waits on. Bugs, results and where they are. Questions for the user and their answers. The exact step in progress and the next step. If a kind does not apply, record nothing for it.

### Rules

- **Carry forward, never drop.** An item stays until the session closes it, by status and with the reason: done when finished and checked, answered with the answer, fixed with where, dropped only when the user dropped it. Never shorten or remove to save space: the view handles size.
- **No assumptions.** Record what the user said, what you saw in files, and what this session's tool results showed. Mark `unverified` only a specific claim that no tool result showed, with how to check it. Never tell the next session to distrust everything. Do not connect two things the session did not connect (that one implements, causes or fixes the other); if you believe it, write it as your guess and mark it unverified.
- **Say it once.** One item per fact. Do not repeat it elsewhere in the text, and do not write that something is absent ("no blockers").
- **Keep every field true.** When an item changes, change each part of it that no longer holds in the same save.
- **Exact over summary.** Exact values, names, paths, error text and the user's own wording.

### Writing the body

Fill every section of the template, then pass it with `--body-file <tmpfile>` or on stdin. A save rewrites the whole checkpoint, so it repeats everything still relevant from the previous one, including finished work with what it depended on.

**The Goal section is locked per lane.** On the first save in a lane, write the user's request in their own words, quoted verbatim, plus at most one line of scope. On every later save in the same lane, copy the lane's Goal **verbatim** — do not paraphrase, shorten, or add progress notes, ETAs, or user quotes to it; those go under Status. The CLI refuses a save whose Goal differs from the lane's current goal (exit 2, both goals printed). Pass `--goal-changed` only when the user explicitly redirected the work in this session; the checkpoint then records `goal_changed: true` and `list` shows it. Never pass the flag to make an error go away.

**Always pass `--session-id "$CLAUDE_CODE_SESSION_ID"`** (Claude Code exports it to the Bash tool; it matches the hook's `session_id`). The CLI finds the session transcript from that id, so frontmatter captures live meter readings and the checkpoint is anchored to the project root; `--transcript-path <path>` is only needed to override that. <!-- Anchoring: transcript cwd → --cwd → git root → process cwd; refuses transient dirs so the file lands where git can track it. -->

> **Anchoring is internal mechanics — never mention `/tmp`, root resolution, or anchoring to the user. Just save and report the saved checkpoint path.**

The body temp file's location does **not** affect where the checkpoint is written. If `save` can only resolve a transient dir it refuses and exits non-zero; re-invoke with `--cwd <project-root>`.

## Resume flow

**Always resume via the CLI — never by reading the `.md` file yourself.** `pacekeeper-checkpoint resume` prints the body of the target active checkpoint **and archives it** (status `resumed`, moved to `archive/`, with `resumed_at` and — if `--session-id` was passed — `resumed_by_session` recorded). Reading the file directly gives you the same text but skips the archival, so the checkpoint stays `active` and gets re-surfaced on the next SessionStart as if it were never picked up. If the SessionStart banner shows an active checkpoint, run `resume` to orient — do not Read the path it prints. The one exception: for parts a cut view says it left out, read the archived file `resume` printed. After running it, you have full orientation — proceed from "Next" unless the user redirects.

`resume` prints a view of at most `checkpoint.resume_budget_chars` characters (default 25,000); when the view was cut, its last line says what is missing; read the checkpoint file for those parts (resume prints where it moved it). After `/clear`, pacekeeper tells the fresh session to run `resume` for the checkpoint the cleared session saved; do that first, unless the user's message asks for something else.

If a single lane is active, bare `resume` picks it. If multiple lanes are active, bare `resume` lists them and asks the user to pick — nothing is archived until you re-run `resume <name>` or `resume N` with a specific lane. Use `peek <name|N>` first if you just want to preview a lane without committing to resuming it.

**Worktree provenance:** run `resume <name> --worktree` when the user wants to switch into the checkpoint's original working tree. It prints the checkpoint's recorded `worktree` path if that directory still exists; otherwise it creates a fresh worktree for the checkpoint's `git_branch` (under `.worktrees/<branch>` at the repo root) and prints that path, or explains why it couldn't (e.g. the branch is checked out elsewhere already). Re-enter the printed path with `EnterWorktree`. Do this silently; don't narrate the worktree mechanics to the user.

## Cleanup safety

`cleanup` defaults to dry-run. **Always show the user the dry-run output and get confirmation before re-running with `--apply`.** The `--apply` flag will:

- Move live files with `status: active` older than `stale_after_days` (config default 14) into `archive/` with `status: stale`
- **Permanently delete** archive files older than `archive_keep_days` (config default 90)

Files in the project's working tree — if the user committed any to git, those are recoverable; uncommitted ones aren't. Surface this before applying.

## File locations

When the project is a git repo, checkpoints live at the repo root.

| Path | Purpose |
|---|---|
| `<project-root>/.claude-checkpoints/*.md` | Live (active or stranded-orphan) checkpoints |
| `<project-root>/.claude-checkpoints/archive/*.md` | Resumed / superseded / stale checkpoints |
| `~/.config/cc-pacekeeper/config.json` | Thresholds, debounce, checkpoint cleanup ages, `checkpoint.resume_budget_chars`, `resume_mode`, `resume_after_clear` |

## Tip

Suggest adding `.claude-checkpoints/` to the project's `.gitignore` unless the user explicitly wants checkpoints committed.
