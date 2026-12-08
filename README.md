# custom-competition-package

A durable multi-agent competition workflow for [Pi](https://pi.dev). Eight agents — scout, researcher, critic, planner, solver, trainer, reviewer, submitter — work in rounds toward one goal: **rank 1 on the final leaderboard**. The workflow always knows which step it is in, so closing Pi, a crash or an exhausted account leads to resuming, not starting over.

```text
round 0   scout ─► (researcher → critic, 2 turns by default) ─► planner
round N   planner ─► solver ─► trainer ⏳ ─► collect ─► [cleanup] ─► reviewer ─► submitter ─► [score ⏳] ─► planner
schedule  scout checks discussions every few hours, and posts the questions other agents ask for
```

The design, and the reasons behind each choice, are in [DESIGN.md](DESIGN.md).

## The three packages

| Package (repository) | What it does | Needed here |
|---|---|---|
| custom-multi-account-package (`multi-account-package`) | Several logins per provider, account pools, automatic switch to the next account | yes, **0.4.0+** for project limits and account waits |
| custom-pi-subagent-package (`pi-subagent-package`) | Runs the agents: persistent sessions, models, accounts, MCP servers | yes, **0.4.3+** |
| **custom-competition-package** (`competition-package`) — this one | `/init`, the eight agents, the durable workflow | — |

## Requirements

Check these once per machine before the first competition:

| What | Why | How to check |
|---|---|---|
| Pi **1.6 or 1.7** (tested 1.6.0, 1.7.0), Node ≥ 22.19 | runs everything | `pi --version` |
| The two other packages | agents and accounts | `pi list`; Pi warns at startup if one is missing |
| An MCP server named **`browsermcp`** + the Browser MCP Chrome extension | scout, researcher, critic and submitter browse | `pi mcp list` shows `browsermcp` |
| `git` and a **private GitHub repository** for the competition | the solver pushes code; training clones it | `git remote -v` |
| **Kaggle CLI** with `~/.kaggle/kaggle.json` | training on Kaggle, submission scores | `kaggle competitions list` |
| `ssh` to your GPU server with a key (no password prompt) | training on SSH | `ssh <host> echo ok` |
| A MinIO client and a bucket | data storage | e.g. `mc ls <alias>/<bucket>` |
| Python with `wandb` on the training machines | training logs | — |
| Credentials as **environment variables** of the Pi process | packaged for each training run; never written to the project | see below |

Credentials (PowerShell). Set them **before starting Pi**, in the same window, or store them once as user variables:

```powershell
# this window only
$env:MINIO_ENDPOINT = "https://minio.example.com:9000"
$env:MINIO_ACCESS_KEY = "..."
$env:MINIO_SECRET_KEY = "..."
$env:GITHUB_TOKEN = "..."        # fine-grained, read access to the competition repository is enough for training
$env:WANDB_API_KEY = "..."

# or permanently for your Windows user (new windows see them)
setx MINIO_ENDPOINT "https://minio.example.com:9000"
```

To add BrowserMCP: install the [Browser MCP extension](https://chromewebstore.google.com/detail/bjfgambnhccakkhmkepdoekmckoijdlc) in Chrome, then `pi mcp add browsermcp -- npx -y @browsermcp/mcp@latest`. The first time an agent browses, the extension asks you to **Allow** (check the code matches).

## Install, update, uninstall

Quit Pi first, then in PowerShell:

```powershell
# Install the three packages (they follow main: updates bring the latest version)
pi install git:github.com/NguyenTheMinhDuc2305/multi-account-package
pi install git:github.com/NguyenTheMinhDuc2305/pi-subagent-package
pi install git:github.com/NguyenTheMinhDuc2305/competition-package

# Update everything that follows main
pi update --extensions

# Optional: pin released versions (e.g. to keep one version during a competition)
pi install git:github.com/NguyenTheMinhDuc2305/competition-package@v0.3.16

# Check
pi list

# Uninstall (your project's files, docs and workflow state are kept)
pi remove git:github.com/NguyenTheMinhDuc2305/competition-package
```

Start Pi again afterwards. Pi treats a tagged and an untagged install of one repository as the same package (installing one replaces the other).

## Start a new competition (empty repository)

1. **Create the repository** (once):
   ```powershell
   mkdir C:\Competitions\Kaggle\my-comp
   cd C:\Competitions\Kaggle\my-comp
   git init
   git remote add origin https://github.com/<you>/my-comp.git    # a PRIVATE repository you created on GitHub
   ```
2. **Set the credentials** in this PowerShell window (see Requirements), then start Pi here: `pi`.
3. **Copy the kit into the repository**: `/init`. It creates `.pi/agents/` (the eight agents), `.pi/prompts/`, `.pi/competition/resources.md` and the proposal template, and adds `docs/` and `.pi/competition/` to `.gitignore` (they stay on your machine).
4. **Trust the project** so Pi loads its agents: `/trust`, then `/reload`. Check with `/agents`: the eight agents are listed as `(project)`.
5. **Describe your resources** in `.pi/competition/resources.md`, in your own words: when the SSH server may be used, the Kaggle GPU quota, when Colab is acceptable, how much local disk the results may use. The planner reads it every round.
6. **Start the workflow** with the competition's URL (Kaggle and Zindi are recognised from the URL):
   ```text
   /run start https://www.kaggle.com/competitions/<slug>
   ```
   This also writes `.pi/competition/workflow.json` with default numbers (see Settings).
7. **Run the first steps one by one** and watch them (see Watching it work):
   ```text
   /step          the scout reads the competition, downloads and processes the data, writes docs/Overview.md and docs/Data.md
   /run status
   /step          the researcher starts the debate …
   ```
8. **Let it run** once you trust what the agents do: `/autoloop on`. It stops by itself when it must wait (training, scores, quotas) or needs you (Colab, an unresolved failure). Read progress in `docs/` and with `/run status`.

## Add the workflow to a competition already in progress

1. In the repository, start Pi and run `/init`. If it finds earlier work (code, notebooks, weights, submission files, notes like `COMPETITION.md`/`PLAN.md`, `wandb/`), it says so and lists it in `.pi/competition/adopt-inventory.json`. It changes none of your files.
2. `/trust`, `/reload`, fill `resources.md` (as above).
3. `/run start <competition url>`. With earlier work found, the workflow **adopts** it: it first collects facts with code (git history; Kaggle submission history), then the scout writes `docs/Overview.md`, `docs/Data.md`, `docs/Progress.md` from what exists, the researcher rebuilds `docs/PROPOSAL/` from past experiments (marking sources, writing "not found" instead of guessing), the critic checks them, and the planner continues at the next round. Use `--fresh` to ignore the earlier work, `--adopt` to force adoption.
4. Continue with `/step` or `/autoloop on`.

## Day to day

| You want to | Do |
|---|---|
| See where it is | `/run status` (also: the status bar at the bottom, and the live panel while an agent works) |
| Run one step | `/step` (also after `/run stop`; with the TUI it runs in the background, so you can keep typing) |
| Let it run by itself | `/autoloop on` (stays on: Pi continues it when you start Pi again) |
| Pause after the current step | `/autoloop off` or `/run stop` |
| Stop the agent working right now | `/run stop --now` (works while a step runs; its step runs again later, told it was interrupted) |
| Continue after stopping | `/run resume` (Pi's own `/resume` is for chat sessions) |
| Train on Colab when asked | Open the notebook the trainer prepared (path in the message), fill the placeholders (`MINIO_*`, `GITHUB_TOKEN`, `WANDB_API_KEY`), run it, put the results zip where the instructions say, then `/run done <step>` |
| Continue after fixing a problem it asked you about | `/run done <step>` (e.g. after a manual cleanup or download) |
| Run a step's agent again | `/run retry <step>` |
| Decline a duplicate or unwanted submission | `/run skip <waiting-submit-step> <reason>` (no upload; records the decision and advances the round) |
| Change how an agent works | Edit its file in `.pi/agents/` (e.g. `planner.md`); it applies from its next step |
| Change an agent's model | `/agent-model <agent> [provider/model[:thinking]]` |
| Close Pi | Just close it. Nothing runs while Pi is closed; when you start it again in this folder, overdue checks run at once and, with autoloop on, the workflow continues |

## Watching it work

While an agent works on a step, a live panel above the editor shows it (refreshed every second, removed when the step ends):

```text
🏁 r0.scout · scout · 3m12s — reading the competition, downloading and processing the data
   anthropic-account-2/claude-opus-5-5:medium · pool anthropic · new session
   ✓ mcp__browsermcp__browser {"commands":"tab new https://www.kaggle.com/competitions/…"}
   ▸ $ kaggle competitions download -c demo-comp
   turns 3 · in 45k · out 2k · cache 30k · $0.42
```

Step, agent, elapsed time and purpose; model and account (and any account switch); the latest actions (▸ = running now); usage. When a step ends, one line says so and what comes next:

```text
competition: ✓ r0.scout (scout) done after 12m03s: Overview.md and Data.md written; data on MinIO — next: r0.research.t1 (researcher)
competition: ⏳ r1.train (trainer) after 2m10s: training on kaggle; next check 14:15
competition: ⏳ r1.train (trainer): training on kaggle — still running at 14:15; next check 14:30
```

While a step waits (training, a score), every check adds one line with what it saw and when the next check is.

Each agent's full session is in the file `/agents` lists; open it with `pi --session <file>`.

## Commands

| Command | Effect |
|---|---|
| `/init [--force] [--dry-run]` | Copy agents, prompts, `resources.md`, proposal template; `.gitignore`; detect earlier work. Never overwrites your edits without `--force` (which keeps a `.bak`) |
| `/run start <url\|name> [--name N] [--platform kaggle\|zindi\|other] [--adopt\|--fresh]` | Start the workflow in this repository |
| `/run status` | Competition, round, best score; running / sleeping (next check) / waiting-for-you steps; resources not cleaned up; protected resources; recent steps |
| `/step` | Run exactly one step now, also when the workflow was stopped (autoloop stays off). Runs in the background with the TUI |
| `/autoloop [on\|off]` | Run steps by itself until something must wait or needs you |
| `/run done <step>` | You did what a waiting step asked |
| `/run retry <step>` | Run a step's agent again (its earlier result is set aside) |
| `/run skip <step> <reason>` | Explicitly skip **only a waiting submission after a passing review**; no submitter runs and no upload is attempted by this command. Records the user's reason, closes this round without a score, and prepares the next one. With autoloop on, the next round may start immediately; use `/autoloop off` first if you want to inspect it. Do not use `/run retry` plus a handoff note to request a skip; an agent may still submit. Check the platform's submission history if an earlier attempt might already have uploaded |
| `/run recheck <step> [check]` | Watch a waiting job (training, submission) again: errors reset, first check now; nothing runs again. Optional new check as JSON, e.g. `'{"kind":"command","command":"bash .pi/competition/check.sh"}'` |
| `/run report-every <duration\|off\|default>` | How often training progress is reported in the chat: e.g. `30m`, `2h`; `default` = at every check; `off` = no progress reports (the start and final reports are always posted). Saved as `reportEverySec` in `workflow.json` (refused, unchanged, if that file is not valid JSON); `/run status` shows it |
| `/run stop [--now]` | Stop (`--now` also stops the agent working now) |
| `/run resume` | Continue a stopped workflow (turns autoloop on) |

The prompts `/brief`, `/plan`, `/solve`, `/test`, `/review`, `/research`, `/submit` (also copied by `/init`) are for working by hand, outside the workflow.

## The agents

Every agent's instructions state the goal (**rank 1**). Agents never read each other's conversations; they share knowledge through files.

| Agent | Role | Model · thinking | Browser |
|---|---|---|---|
| scout | Competition page, rules, timeline; downloads and processes the data to MinIO; `Overview.md`, `Data.md`; discussions on schedule; posts the questions other agents ask for | `anthropic/claude-sonnet-5-5` · medium | yes |
| researcher | Proposals likely to close the gap to rank 1; defends or revises them in the debate | `anthropic/claude-fable-5-2` · high | yes |
| critic | Challenges proposals before anything runs (rules, leakage, duplicates, feasibility, expected gain); verdict per proposal | `openai-codex/gpt-6-astra` · high | yes |
| planner | Picks the next proposal and where to train, rejects weak ones, asks for research, or waits | `anthropic/claude-opus-5-5` · high | |
| solver | Implements the experiment (W&B logging), pushes to GitHub | `anthropic/claude-opus-5-5` · high | |
| trainer | Launches training on SSH/Kaggle, prepares Colab notebooks, downloads and verifies results, cleans up | `anthropic/claude-sonnet-5-5` · medium | |
| reviewer | Checks results: validation, leakage, overfitting, rules; writes insights | `openai-codex/gpt-6-astra` · high | |
| submitter | Submits within the daily limit; reports score, rank and the gap to rank 1 | `anthropic/claude-sonnet-5-5` · medium | yes |

Why: the strongest models where a mistake costs a whole round (planning, code, ideas); a different provider for the critic and the reviewer, so they do not share the blind spots of the agents they check; Sonnet with medium thinking for the agents that mostly run tools (browsing, CLIs, uploads), which saves quota.

- The critic and the reviewer need an **OpenAI Codex** login (`/login`), the others an **Anthropic** login. A missing login makes that step fail with "not logged in" and, after retries, ask you.
- With custom-multi-account-package each agent takes an account from its model's pool (`/pool`), so the Codex quota is used mainly by the critic and the reviewer: watch `/usage`.
- **Change them** per project in `.pi/agents/<agent>.md` (`model:`, `thinking:`), or on this machine for every project with `/agent-model <agent> <provider/model[:thinking]>` (this wins over the file; `/agent-model <agent> reset` undoes it). `/agents` shows what each agent uses and why.
- Repositories initialised before this version have agents without a model (they follow your session's model): run `/init --force` to get the new files (your edited ones are kept as `.bak`).
- The bundled research/scout/planning/solving/review agents now allow both provider-specific web search tools. Only the tool matching each agent's model is offered: Claude → `anthropic_web_search`, Codex → `codex_web_search`. Older projects need `/init --force` to update their `tools:` lines; edited files are backed up to `.bak`. Submitter and trainer have no web search allowlist.

## Files

```text
<repo>/
├── docs/                          shared memory, NOT committed (read it to follow the competition)
│   ├── Overview.md                competition: problem, metric, timeline, prizes, rules, limits
│   ├── Data.md                    the data, with charts
│   ├── Progress.md                rank and score over time (charts generated by the workflow; do not edit)
│   ├── PROPOSAL/proposalNN.md     each direction: hypothesis, debate verdict, status, results, W&B link, insights
│   └── assets/                    charts
└── .pi/
    ├── agents/                    the eight agents (edit them per competition; commit them if you like)
    ├── prompts/                   optional prompts for working by hand
    └── competition/               the workflow, NOT committed
        ├── resources.md           your resources and limits, in words (you edit)
        ├── workflow.json          numbers the engine uses (you may edit)
        ├── state.json, journal.jsonl, lock.json   durable state (do not edit while Pi runs the workflow)
        ├── handoff/               what each step hands to the next
        ├── debate/                researcher ⇄ critic debates
        ├── requests/              questions to post (any agent writes, the scout posts)
        ├── discussions.json       threads seen, our questions, replies
        ├── results/               each step's JSON result
        ├── runs/rN/               training results downloaded to this machine
        ├── usage.json             training resources used so far
        └── progress.json          recorded scores
```

## How it works

### Steps, results and resuming

Each step is one agent with one task: what to read, what to do, and a **JSON result file** to write last. The workflow records the step as done only when that result is valid; otherwise it retries (showing the agent the problem), then asks you. Every transition is written to `state.json` and `journal.jsonl` first. A step that was running when Pi closed or crashed runs again (told it was interrupted) unless its valid result was already written. **Exception: quota-interrupted steps and interrupted train/submit runs require successful fresh agent confirmation**, never automatic acceptance of an existing result (a crash may have hidden the quota failure). One Pi window drives a workflow at a time; others can read `/run status`.

On a model-pool quota failure, the workflow preserves progress and moves prior results to `.pi/competition/results/unconfirmed/<step>/`, clearly labelled **UNCONFIRMED**. It waits on a plain timer (no model) until the pool's reported cooldown, then reruns the **same persistent agent**. The agent must read workflow state, prior results, handoff and session, and query the original Kaggle/SSH job or platform submission with its original account/identifiers before confirming. A new launch/upload is allowed only after establishing the previous attempt did not happen; unresolved train/submit outcomes must return `needs_user`. A successful run must write a fresh valid canonical result with the current attempt's `quotaRecoveryToken` and a nonempty `quotaRecoveryEvidence` account of its checks; a stale file or failed/aborted run cannot advance the step. The engine checks this contract, not the truth of remote observations.

The recovery gate survives restart, repeated quota, stop and retry; old-format pool waits and their `.stale` results migrate automatically. Legacy external job checkers are kept as evidence (`wait.json`), not allowed to finish a gated step; confirmation is scheduled instead. For Colab, the trainer verifies the user's completed local outputs against the original notebook/handoff and writes a fresh confirmed `completed` result, or returns `needs_user` for missing/unresolved evidence. `/run done` on such a step reruns confirmation rather than declaring training finished; `/run recheck` and `/run skip` cannot bypass the gate. `/run retry` can explicitly try the agent before the timer expires, but still requires fresh confirmation. No timed cooldown in the quota error means normal bounded failure retries, with the same evidence/confirmation safeguards.

Idle user actions reload authoritative state under the acquired workflow lock, so an older window cannot erase a newer recovery gate. While a checker is in flight, workflow mutations ask you to wait for it to finish. Stop/autoloop remain available during an agent run without replacing its state. Archiving results/evidence checks ownership inside the lock claim; late agent/check replies after takeover cannot mutate the new owner's workflow.

### Rounds

- **Round 0**: the scout documents the competition and prepares the data; by default the researcher and critic debate for **two turns**, then the planner chooses. Adoption retains its single final critic review. Existing critic results without a `consensus` field remain compatible.
- **Debate count**: `debateTurns` defaults to 2 (1–6 allowed), snapshotted when research starts. Reaching the planner is not a claim of consensus: negative verdicts and unresolved disagreements remain part of its decision.
- **Each round**: the planner picks one proposal and the training location (from `resources.md` and `usage.json`), or rejects proposals, asks for new research, or waits (e.g. "SSH only at night"). The solver implements it; the trainer launches training; the reviewer checks the downloaded results; the submitter submits by itself.
- **Failures**: a failed training or review sends the solver back (2 more attempts by default), then the round is abandoned. N rounds without a better leaderboard score (default 3) force new research; N more stop the workflow and ask you. Reaching rank 1 stops it (configurable). The final deadline stops it.

### Training

- **SSH** and **Kaggle** (Kaggle API): launched automatically with temporary credentials (a private dataset on Kaggle; a temporary file in a temporary run folder on SSH). The workflow checks the job on a timer, with plain commands and no model calls. When the job ends, the trainer **downloads and verifies the results locally before deleting anything**, then deletes code, data and credentials remotely. If cleanup cannot finish, the workflow stops and tells you what is left.
- **Which Kaggle key**: the trainer records the **name** of the variable holding the API key it pushed with (in Pi's environment or the project's `.env`, e.g. `kaggle_training_token1`) in the check: `{"kind":"kaggle-kernel","slug":"user/kernel","token":"kaggle_training_token1"}`. The workflow checks the kernel with that key, and the trainer downloads the output and deletes the kernel with the same key, which matters when a project spreads kernels over several Kaggle accounts (an account cannot see another account's private kernel). Only the name is stored; the key is read when needed and given to that one `kaggle` process (`KAGGLE_API_TOKEN`), never printed or written. The `kaggle` CLI is looked up in `KAGGLE_CLI`, the project's `.venv`, `PATH`, then `~/anaconda3` and similar install folders.
- **Colab**: yours. The trainer prepares a notebook with placeholders and the workflow waits for `/run done`.
- **Data** lives on MinIO; reused weights are uploaded there as data. Results come to `.pi/competition/runs/` on this machine. Code lives on GitHub. Training logs go to W&B.

### Submission

The submitter submits by itself within the daily limit. Each submission has an idempotency key; after a crash the platform is checked before submitting again. When the limit is reached, the step sleeps until it resets. For **code competitions**, the submission notebook runs offline from a private weights dataset; both are **protected** and never cleaned up. Scores and ranks go to `docs/Progress.md` with charts.

### Training reports in the chat

A launched training is reported in your main chat, written by code from its check (no model call, no tokens, and the reports are removed from what any model sees):

```text
🚀 Training started · r3.train · demo-comp
proposal proposal04 · on ssh
check: command `bash .pi/competition/check-r3.sh` · every 15m00s
next check 14:20 · deadline 2026-12-09 06:00 · started 14:05

⏳ Training progress · r3.train · demo-comp
status running · running for 1h15m · next check 15:35
epoch 7/20 · loss 0.412 · val AUC 0.801 · ETA 2h10m

✅ Training finished · r3.train · demo-comp
status complete · ran 3h20m · next: collect the results
```

- **Start** when the trainer reports the job launched; **progress** at each check (status running, complete, failed or unknown, time since launch, next check); **final** when the check says complete or failed.
- A `command` check's lines before its status line are its own report, shown as is: the last 20 lines, at most 2 KB, with secrets redacted: values of secret-looking variables in Pi's environment and the project's `.env` (names containing kaggle, token, key, secret, passw or credential, e.g. `WANDB_API_KEY`), `KGAT_…`, `sk-ant-…`/`sk-…`, `hf_…`, `ghp_…` tokens and `…_TOKEN=…` assignments. The trainer writes such checks (epoch, loss, metric, ETA). Kaggle-kernel and SSH-marker checks report what they saw (kernel status, marker file).
- `/run report-every 30m` limits progress reports to one per 30 minutes; `off` keeps only start and final. Reports are custom chat messages: they never start a turn (while one runs, they appear when it ends). If posting fails (e.g. after `/reload`), the workflow logs it and carries on.

### Waiting for an account (multi-account queue)

With custom-multi-account-package's project limits, usage threshold or when every account of a pool is cooling down, the agent is **not started** and the step gets `no account available yet in pool "<pool>" (<reason>); not started, retry in <N>s`. The step then simply sleeps that long (15 s to 15 min) and runs its agent again: not counted as a failure, no quota recovery and no evidence moving (nothing ran, so this holds for training and submission steps too). The journal records `account-wait` with pool, reason and wait. There is no early wake when an account frees sooner: the timed retry is the queue's retry (`/run retry <step>` tries at once). This is different from `quota exceeded or unavailable on every account of pool …`, which happens during a run and keeps the quota-recovery safeguards above.

### Waiting

Waiting never costs model calls: a sleeping step has a checker (Kaggle kernel status, Kaggle submission score, SSH marker files, a command, or a time) run on a timer **inside Pi**. A command check runs in the same bash as Pi's `bash` tool (`shellPath` in settings, else Git Bash on Windows), from the project folder, so it behaves as when the agent tried it. While your own chat turn runs, agents are not started; the timer looks again shortly.

## Settings

- **`.pi/competition/resources.md`**: your training resources and limits, in words. The planner reads it every round.
- **`.pi/competition/workflow.json`**: `debateTurns` (2, integer 1–6), `discussionCheckHours` (6), `noImprovementRounds` (3), `maxStepRetries` (2), `maxFixAttempts` (2), `stopAtRank1` (true), `finalPhaseHours` (48), `defaultCheckEverySec` (900), `maxCheckErrors` (6). Invalid values are ignored (defaults used).
- **Agent files** in `.pi/agents/`: instructions, tools, browser access per agent.
- **Models and accounts**: `/agent-model`, and the pools of custom-multi-account-package (`/pool`).

### Upgrading older AGY workflows

Antigravity/AGY has been **removed**, not just disabled. There is no CLI runner, reviewer prompt/schema or opt-in mode. Old `agyEnabled` and `agyModel` keys are ignored with a warning; remove them from `workflow.json`. Researcher (Anthropic/Fable), critic and planner models are unchanged. Explicit/snapshotted debate counts are preserved; absent counts default to 2. `planning-constraints.json` and old reviewer session files are no longer used.

On `/run resume`, `/step`, or the next scheduler tick, the owning engine migrates unfinished legacy reviews **under the workflow lock, before any agent or checker runs**:

- Completed AGY records remain unchanged history and are never replayed.
- An unfinished review with a valid completed critic is explicitly marked `skipped` (obsolete), **not done or consensus**. Its original record, including wait/error/quota evidence, is journaled; existing result/session files are retained but never autoaccepted. Continuation uses that critic's turn/count: next research turn, or a researcher closing summary after the final turn, then planner. Existing downstream work is retained, not duplicated or advanced.
- Missing/ambiguous critic history parks the review and stops for manual inspection. Training/submission and their quota-recovery gates are not bypassed.
- **Either `agy-process-lease.json` or `agy-process-unresolved.json` blocks all continuation**, even if only completed reviewer history remains. The workflow stops and asks you to verify cleanup; it never deletes either guard or starts a process. Do not remove an active lease. Inspect the recorded process and **all descendants**; only after confirming they have exited, manually remove the guard files that remain, **restart Pi**, then `/run resume`. Restarting alone does not clear guards. While either guard exists, continuation commands (`done`, `retry`, `recheck`, `skip`, `resume`, `start`, `/step`, and enabling autoloop) are rejected under the ownership lock **before any state/result mutation**, including for non-AGY train/submit steps and already-stopped workflows. Status, stop, and disabling autoloop remain available. Removed reviews can never be replayed or approved.

For existing projects, manually merge the researcher/critic/planner instructions from `templates/agents/` into `.pi/agents/`, preserving your `model:`, `thinking:`, tools and other customizations. Historical reviews and old closing steps are evidence, never a reason to invoke a removed reviewer or claim agreement over negative verdicts.

### Autonomous submission

The submitter uses BrowserMCP (`mcp: [browsermcp]`) or a supported platform API/CLI through `bash` to submit after a passing review; no manual upload or additional approval is normally required. Kaggle file/notebook submissions follow their respective API workflows. Zindi follows its actual submission page and rules: a code-review requirement does not imply a Kaggle notebook. Keep BrowserMCP connected and logged in, or configure the platform API credentials through environment variables.

The submitter records platform acceptance and checks submission history before retrying or switching channels. Login, access, CAPTCHA, enrollment/terms, or ambiguous upload outcomes are explicit `needs_user` blockers, not successful submissions. Resolve the blocker, then `/run done <submit-step>`: the same submission key is reused and history is checked before continuing. A failed review still prevents submission. Calibration files requested by the planner are prepared by the solver but submitted by the submitter only after review; this does not add a separate pre-review calibration stage.

Existing projects: after updating/reloading the extension, use `/init --force` to refresh submitter/planner/solver instructions (restore intentional edits from the `.bak` files, including resources.md).

## Troubleshooting

**Training failed but collection keeps asking for help:** collection `status` describes the download, not the training. After loading the latest extension, `/run done rN.collect` requeues collection so the trainer can verify existing local logs/partial outputs (without relaunching training). Report `status: "ok"` once verified; failed training then routes to a solver fix, followed by a new training attempt. For legacy contradictory results (`status: "failed"` plus cleanup done), the engine requires a fresh `downloadVerified: true` attestation and nonempty files inside that round's local run directory before accepting collection. Cleanup alone is never proof of a successful download. Older successful collection results remain compatible.


| Symptom | Cause and fix |
|---|---|
| `cannot start: … not trusted` | `/trust`, then `/reload` |
| `cannot start: the competition agents are missing` | Run `/init` in this repository |
| Pi warns `needs custom-pi-subagent-package …` | Install or update it (`pi update --extensions`); 0.4.0+ is required |
| `another Pi window (pid N) is running this workflow` | Use that window, or close it; a lock left by a closed Pi is taken over automatically |
| A step shows `↻ … was interrupted` | Pi was closed during it; `/step` or `/run resume` runs it again |
| A step waits `⏸ … needs you` | Do what it says, then `/run done <step>` (or `/run retry <step>`) |
| Agents say they have no browser | `pi mcp list` must show `browsermcp`; Chrome open and the extension allowed |
| Agents fail to reach MinIO / GitHub / W&B | The credentials are not in Pi's environment: set them, then start Pi from that window |
| Commands behave strangely in Git Bash (`pi -p "/step"`) | Git Bash rewrites arguments starting with `/`. Use PowerShell, or type `//step` |
| `could not check (Connection closed by … port …)` on an SSH training | The server dropped the connection. Each check already tries 3 times and the next check comes after 2, 4, 8 … minutes; after `maxCheckErrors` failed checks it asks you. If it is constant, check `ssh <host> echo ok` from PowerShell and the server's sshd limits |
| `could not check (unexpected output (exit 1): <3>WSL … execvpe(/bin/bash) failed …)` | Before 0.3.9, command checks ran through `cmd.exe`, where `bash` is WSL's launcher in System32. Update (`pi update`), close the Pi window running the workflow and open it again in the repository: the overdue check runs at once in Git Bash and the count of failed checks resets. Do **not** `/run retry` a waiting training step (that runs the trainer again); if it already asks for you, `/run done` only after the job really finished |
| `agent "…" is already running (process N)` after a `/reload`, or `This extension ctx is stale …` | Before 0.3.10 (competition) and 0.4.2 (subagents), reloading while an agent ran left it running on the old extension. Update both, then close that Pi window and open it again (a reload is not enough to free a lock the old version left). A step whose agent had finished is picked up from its result; otherwise it runs again |
| A training was "finished" and collected although nothing was launched (`rN.train` done right after a failed attempt) | A bug before 0.3.11 (a wait to run the trainer again counted as the end of the training). Update; the workflow repairs itself on its next run: the collect step is dropped and the training step runs again |
| An agent waits `busy with another run of its session` | Another run of the same agent (another window, or a run still finishing) holds its session; the step waits and is not counted as a failure |
| `could not check … Authentication required to call the Kaggle API` | The check calls the plain `kaggle` CLI, which has no login in Pi's environment: the key the kernel was pushed with lives elsewhere (e.g. `kaggle_training_token1` in the project's `.env`). The kernel keeps running: **do not `/run done` or `/run retry`**. Name that key in the check: `/run recheck <step> '{"kind":"kaggle-kernel","slug":"user/kernel","token":"kaggle_training_token1"}'`. From 0.3.13 the trainer records the key's name itself |
| `could not check (Permission 'kernels.get' was denied …)` | The key named in `token` belongs to another Kaggle account than the kernel; name the key of the account that pushed it (`/run recheck` as above) |
| A step waits with `waiting for an account of pool "…" (project limit reached; queue position 2)` | custom-multi-account-package refused to start the agent (project limits, usage threshold, every account cooling); its project waits in the pool's queue. The step retries by itself after the given time; nothing ran, nothing to confirm. To give it a slot: raise the limit (`/label-account <account> projects <n>`), or wait for another project's agents to finish |
| A step waits with `every account of pool "…" is at its limit` | All accounts of the agent's model are on cooldown (limit, billing). The step runs again by itself when the first one is usable (time in the message, `/pool` shows the cooldowns); nothing to do. To use an account sooner (topped up): `/pool reset <pool>` (or `/pool clear`), then `/run retry <step>` |
| A step `failed 3 times: the agent failed: This extension ctx is stale after session replacement or reload` | A Pi window started before 0.3.10 kept its old workflow running after `/reload`, beside the new one. Close that Pi window completely and start it again (an update alone does not remove the old one from memory). Since 0.3.16 such a left-over instance stops at once without recording a failure. The steps it parked stay with you: `/run retry <step>`, or for a submission you do not want, `/run skip <step> <reason>` |
| `could not check (kaggle: command not found)` | The `kaggle` CLI is not installed where the workflow looks: set `KAGGLE_CLI` to its full path before starting Pi, or install it in the project's `.venv` |
| Autoloop restarted by itself when you opened Pi | That is intended; `/autoloop off` to stop it |

## Limits

- Nothing runs while Pi is closed (no OS scheduler or background runner yet); reopening catches up.
- Durability is per step: a step interrupted mid-way runs again. Agents are told to check what they already did; submissions carry an idempotency key and are checked on the platform first.
- One agent works at a time (discussion checks run between steps).
- Resource limits in `resources.md` are guidance for the planner, not enforced by code. **Local storage is not cleaned automatically**: old weights stay in `.pi/competition/runs/` until you delete them.
- Browser tab isolation between agents is instruction-based.
- The agents' external actions (Kaggle API, SSH, MinIO, W&B, submissions) are done through their tools and are as reliable as those tools and credentials. The automated tests use fake agents and commands; one real step (the planner) was verified through the real subagent package and model.

## Develop

```bash
npm install
npm run check      # tsc --noEmit
npm test           # unit tests: /init, adopt detection, engine (rounds, crashes, retries, Colab, cleanup,
                   # fixes, stop conditions, quotas, discussions, lock), checkers, results, charts, live panel
npm run e2e        # real pi processes: /init, the workflow end to end with fake agents,
                   # and the live panel in RPC mode (tested on Pi 1.6.0 and 1.7.0)
```

```
extensions/index.ts      Pi glue: /init, required-package warning
extensions/workflow.ts   Pi glue: /run, /step, /autoloop, timer, lock heartbeat, status bar, live panel, subagents:run
src/engine/              state, journal, lock, step types, checkers            (no Pi imports)
src/workflow/engine.ts   the workflow: steps, transitions, retries, waiting, stop conditions
src/workflow/tasks.ts    the task each agent receives
src/workflow/results.ts  the JSON result contract per step
src/workflow/live.ts     the live progress panel
src/workflow/progress.ts docs/Progress.md and its SVG charts
src/workflow/config.ts   workflow.json
src/init.ts, adopt.ts    /init, earlier-work detection
templates/agents/        the eight agents /init copies
templates/prompts/       optional prompts (/brief, /plan, …) for working by hand
templates/competition/   resources.md, proposal template
```

## License

MIT
