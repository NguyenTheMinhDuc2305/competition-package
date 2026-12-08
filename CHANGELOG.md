# Changelog

## [0.3.20]

- Requires custom-multi-account-package 0.4.0+ and custom-pi-subagent-package 0.4.3+ for account waits; training reports work without them. Restart every Pi window after updating.
- Account wait: when custom-multi-account-package refuses to start an agent (`no account available yet in pool "<pool>" (<reason>); not started, retry in <N>s` — project limits, usage threshold, every account cooling), the step sleeps N seconds (clamped 15 s–15 min) on a plain timer and runs its agent again. Not a failed attempt, no quota-recovery gate and no evidence moving, for every step kind including train/submit (nothing ran). Journal event `account-wait` (pool, reason, waitSec). Handled before the pool-exhausted logic; the two error patterns are disjoint (tested). No early wake when an account frees sooner (`/run retry` tries at once).
- Training reports in the main chat, written by code (no model, no tokens): a start report when a training is launched (step, competition, proposal, location, check and job, interval, deadline, next check), a progress report at every training check (status, time since launch, next check, the checker's own lines) and a final report on complete/failed. Posted with `pi.sendMessage` as `competition-report` messages that never start a turn, shown with a compact renderer and removed from every model request by a `context` handler. A failing post (stale context) is logged and never affects the workflow (`EngineDeps.report`, engine stays Pi-free).
- `command` checks: the lines before the status line are the check's report, shown as is (last 20 lines, at most 2 KB, ANSI removed, Kaggle keys and other known secrets redacted). Kaggle-kernel and SSH-marker checks report what they saw. The trainer template now asks for such a short report (epoch, loss, metric, ETA) before the status line.
- `/run report-every <duration|off|default>`: at most one progress report per duration (`reportEverySec` in `workflow.json`; absent/null = every check; `"off"` = progress off, start and final are always posted). `/run status` shows the setting.
- Review fixes: report redaction also covers environment values whose names look secret (`kaggle|token|key|secret|passw|credential`, not tool/folder paths such as `KAGGLE_CLI`), e.g. `WANDB_API_KEY` or `DB_PASSWORD` printed alone, and `sk-ant-…`, `sk-…`, `hf_…`, `ghp_…` and `KGAT_…` shapes. `/run report-every` refuses to overwrite a `workflow.json` that is not a valid JSON object ("fix .pi/competition/workflow.json first"). Reports are built inside the failure guard: a failing builder is logged and never keeps a training step from finishing or its collect step from being created.
- Tests: account wait for scout/train/submit (no retries, no quota recovery, reruns after the wait), pattern disjointness, quota exhaustion still gated; start/progress/final reports, kaggle/ssh lines, report-every throttling and off, failing report callback, command report extraction/redaction/bounds, context filter and renderer. E2E: a launched training with a command check printing report lines → start, progress (key redacted) and final reports, without any model request.

## [0.3.19]

- Removed Antigravity/AGY integration entirely: CLI runner/process containment helpers, dispatch, prompt/schema, inline review helpers and supported config options. Old `agyEnabled`/`agyModel` keys are ignored with a helpful warning. Researcher → critic → planner uses the existing two-turn default; explicit/snapshotted counts and single-review adoption remain supported. Anthropic/Fable and other agent models are unchanged.
- Locked restart migration preserves completed reviews as history. Unfinished legacy reviews are explicitly bypassed as obsolete (never successful/consensus), with their original records journaled and files retained as evidence. Continue from the completed critic through remaining research turns or a closing summary/planner; never advance existing train/submit work or relax quota recovery. Missing/ambiguous critic history stops for inspection.
- Legacy process leases/unresolved markers stop all continuation without deletion or spawning. Verify all prior processes/descendants have exited, manually clear remaining guards, restart Pi, then `/run resume`. Removed reviews cannot be approved/replayed via done/retry/recheck.
- Fixed a process-guard bypass in user continuation commands: both legacy guards are checked under acquired ownership before done/retry/recheck/skip/resume/start/step/autoloop-on can mutate any step or evidence, including non-AGY training/submission and stopped workflows. Status, stop and autoloop-off remain available. Added byte-for-byte state/result/journal and quota-gate preservation regressions plus real-Pi command coverage.
- Updated README and agent templates; replaced opt-in runner tests/E2E cases with old-config, restart migration, preserved history, lock/guard and no-false-consensus regressions. Existing training/submission quota regressions remain intact.

## [0.3.18]

- Added opt-in AGY ideas review (`agyEnabled: false` by default), preserving legacy two-party counts and old critic JSON. Enabled debates snapshot mode/count, run researcher → critic → AGY for at most three cycles, and pass exact active proposal IDs including adoption handoffs.
- AGY-enabled critic/AGY reviews must cover exactly the expected active proposal IDs once each. Duplicate, missing, unknown or malformed IDs fail validation and retry the same review for repair, without consuming a new debate cycle; researcher/adoption IDs must be unique nonempty strings. Empty active sets are allowed but cannot yield consensus. Legacy critic contracts remain compatible.
- Consensus is computed from complete, unique approvals for the active proposal set, never a flag alone. Exhausted cycles produce a researcher closing summary preserving disagreements before planning.
- AGY receives inline review evidence and returns JSON; only the owning engine validates and atomically publishes canonical results. Failed/aborted runs cannot advance. AGY quota retries are timed and bounded; recovery still requires fresh token/evidence, with no implicit skip. Existing training/submission recovery gates remain intact.
- AGY review evidence includes the competition deadline and allowlisted planning settings. Optional bounded `planning-constraints.json` supplies numeric resource limits, location enums and availability hours; raw `resources.md` and arbitrary fields are never shared.
- Windows launches the reviewer suspended into a kill-on-close Job Object before resuming it; normal exit, cancellation and parent Pi death terminate descendants, including detached children. Parent liveness is checked before launch. POSIX cleans a private process group; deliberately detached descendants can escape that group. Cleanup waits are bounded.
- An exclusive durable `agy-process-lease.json` prevents overlapping turns through reload/cleanup windows. Unconfirmed cleanup retains the lease, `agy-process-unresolved.json` and an in-memory guard, immediately asks the user, and never auto-retries. After verifying no orphan remains, remove both files, restart Pi and explicitly retry. Session updates/tombstones are fenced to the original engine owner.
- The CLI receives a neutral temporary cwd, an environment allowlist and one stream-JSON stdin prompt (`--print=` initially, explicit conversation ID on resume). These controls and the read-only reviewer instructions are not an OS-enforced read-only sandbox. A real CLI 1.5.22 two-turn smoke test (new conversation and saved-ID resume) passed; no live training or submission is part of that check.
- Shutdown disposes/aborts the engine even when releasing the lock fails. Heartbeat errors fail closed instead of leaving background agents alive.
- Added opt-in/legacy, multi-cycle, contradictory/incomplete verdict, snapshot, adoption, publication fencing and quota regressions, plus fake-CLI E2E coverage. Read-only reviewing is an instruction, not an OS isolation guarantee.
- Adoption no longer inherits an unrelated parent repository's Git history. Kaggle discovery tests isolate their home directories from locally installed Anaconda/Python CLIs.

## [0.3.17]

- Recovery hardening: idle user actions acquire the workflow lock and reload authoritative state before resolving steps; actions cannot replace an outstanding check's snapshot. Stop/autoloop during an agent run retain its shared state. Result/evidence archiving is ownership-checked inside the lock claim, and late agent/check replies are rejected after takeover.
- Legacy quota states with external job checkers now preserve those checkers as unconfirmed evidence and schedule agent confirmation instead. Even an in-flight completed/failed check cannot advance a gated step. Colab recovery can confirm verified completed local outputs with a fresh `completed` result rather than repeatedly asking the user to run training.

- Quota recovery never accepts a launched/submitted result from a failed agent. A durable gate and separate `results/unconfirmed/<step>/` evidence survive repeated quota, crash/restart, stop/retry and old-format pool-wait migration. Cooldowns remain model-free timers. The same persistent agent must inspect state/results/handoff/session and query the original job or submission before confirming; relaunch/upload only after establishing absence, unresolved train/submit outcomes → `needs_user`.
- Confirmation requires a successful agent run, fresh valid canonical JSON, an attempt-specific token and verification evidence. Interrupted train/submit runs also use this gate because a crash may precede recording a quota failure. `/run done`, recheck, skip, busy-agent recovery and stale results cannot bypass it. Non-quota crash recovery for other steps is unchanged.
- Added isolated train/submit regressions for evidence retention, model-free waits, repeated quota, missing/invalid/stale confirmations, failed/aborted agents, crash boundaries, user actions and migration; no live jobs or submissions.

## [0.3.16]

- Fixed: an engine left over from an extension instance Pi had replaced (`/reload` in a Pi window started before 0.3.10) kept running steps beside the current one. Each failed at once with `This extension ctx is stale after session replacement or reload`, was counted as a failed attempt and, after three, handed to the user (seen 19 times in one project: training, collection, solve, discussions, submission). Such an engine now stops for good on that error, writes nothing and counts nothing; the current engine runs the step. Steps parked this way earlier are not resumed automatically (a submission could upload); `/run retry` or `/run skip` them.

## [0.3.15]

- Added `/run skip <waiting-submit-step> <reason>` for an explicit user decision to forgo an already reviewed submission (e.g. an exact duplicate). Only an active workflow, a waiting submission and its passing review are accepted; the submitter does not run, no upload is attempted and no score is invented. The reason and review are journaled; the old agent result is set aside, the step is completed once and the next round is prepared. A repeat cannot advance another round. With autoloop on, the next round runs immediately (use `/autoloop off` first if desired). Earlier uncertain uploads still require checking platform history separately.
- Fixed: a timer waking after `/reload` no longer continues on a stale Pi context; the replacement extension starts its own timer. The old context reference is cleared on shutdown.
- Lock acquisition, heartbeat and release now serialize their read/check/write with an atomic filesystem claim, so two Pi windows cannot both acquire the same workflow at once. An orphaned claim left by a crash is not removed automatically: after closing all Pi windows for the project, remove `.pi/competition/lock.claim` (not `state.json`) and retry.
- Tests: user skip on an actual waiting submission, guards, restart/journal/idempotency, a real two-process lock race and fail-closed orphan check, and real-Pi E2E with a fake blocked submitter. No live submissions.

## [0.3.14]

- Fixed: when every account of the model's pool was at its limit (custom-multi-account-package: `quota exceeded or unavailable on every account of pool …`), each try counted as a failed attempt, and after `maxStepRetries` the step asked the user although the accounts said when they would be usable again. The step now waits until the first account is usable (from the message, +30 s; between 1 minute and 6 hours), not counted as a failure, however often. Only when no account gives a time (e.g. none logged in) is it a failure. A step parked by an earlier version for this reason runs again by itself.
- Fixed: `/run recheck <step>` on a score check (`rN.report`) that had been handed to the user failed with `has no job check to run again`, although the message said to run exactly that. A job step now keeps its wait (check, interval, reason) when it is handed to the user, and recheck goes back to it; for runs parked by an earlier version the check is taken from the training or submit step's result.
- Fixed: `/run recheck` after a job's deadline had passed stopped again at the first check. A deadline that has passed is no longer applied (you chose to keep waiting), and the deadline message now offers recheck.
- Fixed: a Kaggle kernel's status was searched in the whole output, including the kernel's name: a kernel named `…-complete…` counted as finished while running, `…-error…` as failed. The status itself is read now.
- Fixed (Windows): a `kaggle.cmd`/`kaggle.bat` launcher (pyenv and similar) was found but could not be started (`spawn EINVAL`); it is run through cmd.exe, with plain arguments only.
- The `kaggle` CLI is also found in the Scripts folders of python.org installs and `pip --user` (`%LOCALAPPDATA%\Python\…`, `%LOCALAPPDATA%\Programs\Python\…`, `%APPDATA%\Python\…`), newest Python first.
- The login hint now recognises the current CLI's message (`You must authenticate …`) and `Permission … denied`, is shown for Kaggle checks only, and spells out the fix with the job's own check plus `token`. With `token`, `KAGGLE_ENABLE_OAUTH` is not passed on either, so the named key is the one used.
- Checked against the real kaggle CLI 2.0.1: no login → hint; a key named in the project's `.env` → the kernel's status; the key never appears in output.
- e2e: `/run recheck` in real Pi with a check given as JSON (spaces, quotes): checked at once in Pi's bash, the step waits on it, nothing runs; an unknown step and a broken check are refused.

## [0.3.13]

- The Kaggle key a kernel was pushed with is recorded by **name** in its check: `{"kind":"kaggle-kernel","slug":…,"token":"kaggle_training_token1"}` (also for `kaggle-submission`). The workflow reads that key from Pi's environment or the project's `.env` when it checks, gives it only to that `kaggle` process (`KAGGLE_API_TOKEN`), and removes it from any output; the key itself is never stored. Projects that spread kernels over several Kaggle accounts no longer fail with `Authentication required` or `Permission denied`.
- The trainer is told to record the key's name when it pushes; the collect and cleanup steps are told which key to download and delete with.
- The `kaggle` CLI is found even when it is not on Pi's PATH: `KAGGLE_CLI`, the project's `.venv`, `PATH`, then `~/anaconda3`, `~/miniconda3` and similar. A command that cannot start now says `command not found` instead of a bare `exit 1`; the CLI's "outdated version" notice is left out of check results.

## [0.3.12]

- `/run recheck <step> [check JSON]`: watch a waiting job (training, submission) again after its checks failed: error count reset, first check at once, optionally with a new check. The agent and the job do not run again, and the training is not treated as finished (unlike `/run done`).
- When checks keep failing on a job, the message says to fix the check and `/run recheck`, and to `/run done` only when the job really finished; a Kaggle login error explains the likely cause (the plain CLI has no login, e.g. tokens kept in the project's .env) and the fix.
- The trainer must report a check that works with the login it launched with: `kaggle-kernel` only if the plain `kaggle` CLI works by itself; otherwise a `command` check through the project's own script or token.

## [0.3.11]

- Fixed: a training step that was only waiting to run its agent again (retry after a failed attempt, or a busy agent since 0.3.10) was treated as a finished training when the wait ended: the step was marked done ("training finished … collecting the results") although nothing had been launched, and a collect step started. Only a wait for the launched job (kernel, SSH marker, command check) can end a training now; the other waits run the trainer again.
- Repair: a workflow left in that state by an earlier version (training step done without a result, collect step not finished) is corrected by itself the next time it runs: the collect step is dropped and the training step runs again. Steps the user declared done with `/run done` are left alone.
- New `npm run check:reload`: real Pi with the real subagent and multi-account packages; reloads Pi while a step's agent has a model request open and checks that the agent is stopped, its lock released, and the step resumed and finished without `already running`, a stale engine, or the user. (It fails on competition 0.3.9 + subagents 0.4.1, passes on 0.3.10 + 0.4.2.)

## [0.3.10]

- Fixed: `/reload` while a step's agent was running left the old engine alive. It kept the agent running, then carried on with a stale ctx (`This extension ctx is stale …`) and wrote `state.json` alongside the reloaded engine, which meanwhile retried the step and failed on the agent's lock (`agent "solver" is already running (process N)`) until the step needed the user. Now reloading or closing Pi disposes the engine: its agent is stopped, it runs and writes nothing more, and the step stays `running` so the reloaded engine resumes it (accepting its result when the agent had written a valid one).
- An agent that is busy with another run of its session is no longer a failed attempt: the step waits (2 minutes, not counted against `maxStepRetries`) and keeps the result that run writes, accepting it without running the agent again. `/run retry` still starts afresh.
- Tests: a busy agent; dispose on reload.

## [0.3.8]

- Submitter explicitly owns autonomous submission via BrowserMCP or supported platform API/CLI, verifies platform acceptance, and checks history before retrying or switching channels. Solver/planner prepare and hand off artifacts instead of asking the user to upload them.
- Submission tasks distinguish Kaggle notebook/file competitions from Zindi/other platforms; code-review rules no longer automatically trigger Kaggle notebook/dataset creation.
- New submit needs_user contract for concrete access blockers and ambiguous upload outcomes: preserves the submission key, review reference and protected resources across restart/resume, rather than skipping the round or claiming success. A passing review remains mandatory.
- Tests cover platform-specific tasks, blocked-submission recovery, validation and the failed-review gate. Existing projects should refresh templates with /init --force (edited files are backed up).

## [0.3.7]

- Fix failed-training collection loops: collection status is explicitly about downloading/verifying outputs, not the training outcome. A retried collection verifies existing local files and never launches training; stages that never ran need not produce artifacts.
- Accept contradictory legacy failed-collection reports only with explicit downloadVerified attestation, completed cleanup, a known failed training and nonempty local files inside the current round's run directory. Reject missing, empty, escaped or symlinked output locations; cleanup alone is insufficient.
- Recovery warnings no longer falsely claim that nothing was cleaned up. Successful recovery goes to a solver fix, not review/submission.
- Regression tests cover the checker-failure → collection → user-done → fix path, artifact guards and validation. Existing successful collection contracts remain compatible.

## [0.3.2]

- Each agent has its own model and thinking level: researcher `anthropic/claude-fable-5-2` (high), critic `openai-codex/gpt-6-astra` (high), planner and solver `anthropic/claude-opus-5-5` (high), reviewer `openai-codex/gpt-6-astra` (high), scout, trainer and submitter `anthropic/claude-sonnet-5-5` (medium). Before, every agent followed the main session's model and thinking. Change them in `.pi/agents/` or with `/agent-model`; run `/init --force` in repositories initialised earlier.

## [0.3.1]

- Live progress panel above the editor while a workflow step's agent works: step, agent, elapsed time, purpose, model/account/pool (and account switches), the latest actions (the running one marked), usage. Refreshed every second; removed when the step ends.
- One line when each step ends, with the agent's summary and what comes next (or when a launched training is checked next).
- Times are shown as 24-hour HH:MM whatever the system locale.
- e2e: the panel, the end-of-step lines and the status bar checked in a real Pi in RPC mode (UI events).

## [0.3.0]

- **The durable multi-agent workflow** (DESIGN.md): `/run start|status|done|retry|stop|resume`, `/step`, `/autoloop`. Round 0 (scout, researcher ⇄ critic debate), then rounds of plan → solve → train → collect → cleanup → review → submit → score, with scheduled discussion checks and requests to the scout.
- Durable state: `state.json` (atomic) and `journal.jsonl` per transition; a step interrupted by a crash or close runs again unless its valid result was already written; one Pi window drives a workflow (lock with heartbeat).
- Each step's agent writes a JSON result that is validated before the step counts as done; invalid or missing results are retried with backoff and the problem, then the user is asked.
- Waiting without model calls: sleeping steps with checkers (Kaggle kernel status, Kaggle submission score by idempotency key, SSH marker files, command, time) on a timer inside Pi; overdue checks run when Pi starts; autoloop continues by itself.
- Training on SSH/Kaggle with download-and-verify before cleanup; cleanup as its own step; Colab hand-off with `/run done`; protected code-competition submission resources.
- Autonomous submission with idempotency keys and daily-limit sleeping; `docs/Progress.md` with rank and score SVG charts from recorded results.
- Stop conditions: rank 1 (configurable), N rounds without improvement after forced new research, the final deadline, the planner's decision.
- Adopting a running competition: facts collected with code (git history, Kaggle submissions), then adopt-scout → adopt-research → critic → planner.
- `.pi/competition/workflow.json` for the engine's numbers. `.gitignore` now keeps all of `.pi/competition/` local.
- Agents: the JSON result rule; the submitter no longer edits `Progress.md`; the trainer reports a job check instead of waiting.
- Requires custom-pi-subagent-package 0.4.0+ (`subagents:run`).

## [0.2.0]

- Renamed to `custom-competition-package` (GitHub repository unchanged: `competition-package`).
- `/init` also copies the competition agents to `.pi/agents/` (scout, researcher, critic, planner, solver, trainer, reviewer, submitter) for custom-pi-subagent-package, and workflow files to `.pi/competition/` (`resources.md`, proposal template), with the same keep-edits / `--force` backup rules.
- `/init` adds local-only paths to `.gitignore` (`docs/`, training results, workflow state), once, keeping existing content and line endings.
- Adopting a running competition: `/init` detects earlier work (code, notebooks, weights, submission files, notes, `docs/`, `wandb/`, git history) with plain code and lists it in `.pi/competition/adopt-inventory.json` for the agents.
- Startup warning when custom-pi-subagent-package or custom-multi-account-package is not loaded.
- Every agent states the goal (rank 1 on the final leaderboard) and shares knowledge through `docs/` and handoff files.
- `DESIGN.md`: the durable multi-agent workflow (not implemented yet).
- Fixed: the template test failed on CRLF checkouts.

## [0.1.0]

- `/init [--force] [--dry-run]`: copies the package's prompt templates into the repository's `.pi/prompts/`, where Pi loads them as project commands. Edited files are kept; `--force` replaces them after a `.bak` backup. Reloads Pi when the project is trusted, otherwise explains `/trust`.
- Starter prompts: `/brief`, `/plan`, `/solve`, `/test`, `/review`, `/research`, `/submit`.
- Unit tests and `npm run e2e` (real Pi, throwaway project, fake model).
