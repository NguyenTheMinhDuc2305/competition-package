# custom-competition-package

A durable multi-agent competition workflow for [Pi](https://pi.dev). Eight agents — scout, researcher, critic, planner, solver, trainer, reviewer, submitter — work in rounds toward one goal: **rank 1 on the final leaderboard**. The workflow always knows which step it is in, so closing Pi, a crash or an exhausted account leads to resuming, not starting over.

```text
round 0   scout ─► researcher ⇄ critic (debate) ─► planner
round N   planner ─► solver ─► trainer ⏳ ─► collect ─► [cleanup] ─► reviewer ─► submitter ─► [score ⏳] ─► planner
schedule  scout checks discussions every few hours, and posts questions other agents ask for
```

The design, and the reasons behind each choice, are in [DESIGN.md](DESIGN.md).

## Install

The workflow needs the two other packages (Pi warns at startup when one is missing):

```bash
pi install git:github.com/NguyenTheMinhDuc2305/multi-account-package@v0.3.1
pi install git:github.com/NguyenTheMinhDuc2305/pi-subagent-package@v0.4.0
pi install git:github.com/NguyenTheMinhDuc2305/competition-package@v0.3.1
```

- **custom-pi-subagent-package 0.4.0 or newer** is required: the workflow runs agents through its `subagents:run` channel.
- Agents that browse (scout, researcher, critic, submitter) use an MCP server named **`browsermcp`**: `pi mcp add browsermcp -- npx -y @browsermcp/mcp@latest`, then allow it in the Chrome extension.
- The agents use, through their shell: `git`, the **Kaggle CLI** (`kaggle`, with `~/.kaggle/kaggle.json`), `ssh` to your GPU server, a MinIO client, and Python with `wandb`. Credentials for MinIO, GitHub and W&B come from **environment variables** of the Pi process (e.g. `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `GITHUB_TOKEN`, `WANDB_API_KEY`); they are never written to the project.

Requires Pi 1.6 and Node ≥ 22.19.

## Quick start

From the competition's repository:

```text
/init                                                     copy agents, prompts and workflow files; .gitignore
/trust  then  /reload                                     Pi loads a project's agents only when trusted
(edit .pi/competition/resources.md: your SSH/Kaggle/Colab limits, in words)
/run start https://www.kaggle.com/competitions/<slug>     start (platform and slug come from the URL)
/autoloop on                                              let it run; it stops when it must wait or needs you
/run status                                               where it is
```

## Commands

| Command | Effect |
|---|---|
| `/init [--force] [--dry-run]` | Copy agents (`.pi/agents/`), prompts (`.pi/prompts/`), `resources.md` and the proposal template (`.pi/competition/`); add `docs/` and `.pi/competition/` to `.gitignore`; detect earlier work. Never overwrites your edits without `--force` (which keeps a `.bak`) |
| `/run start <url\|name> [--name N] [--platform kaggle\|zindi\|other] [--adopt\|--fresh]` | Start the workflow. With earlier work in the repository it **adopts** it (see below) unless `--fresh` |
| `/run status` | Competition, round, best score; what runs, what sleeps (and the next check), what needs you; resources not cleaned up; protected resources; recent steps |
| `/step` | Run exactly one step now |
| `/autoloop [on\|off]` | Run steps by itself until something must wait or needs you. It stays on: Pi continues it when it starts again |
| `/run done <step>` | You did what a waiting step asked (ran the Colab notebook, cleaned up by hand, checked a job) |
| `/run retry <step>` | Run a step's agent again (its earlier result is set aside) |
| `/run stop [--now]` | Stop; `--now` also stops the agent working now (its step runs again later) |
| `/run resume` | Continue a stopped workflow (Pi's own `/resume` is for sessions) |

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
```

The status bar shows the current step at all times; `/run status` shows everything. Each agent's full session is in the file `/agents` lists (open it with `pi --session <file>`).

## How it works

### Agents and shared memory

Every agent keeps its **own persistent session** (it remembers its earlier rounds), its own model and account (custom-multi-account-package pools; no load balancing), and only the MCP servers its file lists. Agents **never read each other's conversations**; they share knowledge through files:

| Where | What | Who |
|---|---|---|
| `docs/` (not committed) | `Overview.md`, `Data.md` (with charts), `PROPOSAL/proposalNN.md` (hypothesis, debate verdict, status, results, W&B link, insights), `Progress.md` (rank and score charts) | everyone, and you |
| `.pi/competition/handoff/` | What one step hands to the next (plan for the solver, run details for the trainer, …) | the next agent |
| `.pi/competition/debate/` | researcher ⇄ critic debates, append-only | both, the planner |
| `.pi/competition/requests/` | Questions any agent wants posted on the discussion board; the scout posts them | scout |

Each step's task tells the agent what to read, what to do, and the **JSON result file** to write last. The workflow records a step as done only when that file is valid; otherwise it retries (with the problem shown to the agent), then asks you.

### Rounds

- **Round 0** — the scout reads the competition page and rules, downloads and processes the data (to MinIO), and writes `Overview.md`, `Data.md`. The researcher proposes directions; the critic objects (rules, leakage, duplicates, feasibility, expected gain); after the debate turns (default 2) each proposal is accepted, revised, rejected or disputed. No plan approval.
- **Each round** — the planner picks one proposal and where to train (from `resources.md` and the recorded usage), or rejects weak proposals, asks for new research, or waits (e.g. "SSH only at night"). The solver implements it (W&B logging) and pushes to GitHub. The trainer launches training; the reviewer checks the downloaded results; the submitter submits by itself within the daily limit and reports score, rank and the gap to rank 1.
- **Training** — **SSH** and **Kaggle** (Kaggle API) are launched automatically with temporary credentials (a private dataset on Kaggle, a temporary file on SSH); results are **downloaded and verified locally before anything is deleted**, then code, data and credentials are removed. **Colab** is yours: the trainer prepares a notebook with placeholders and the workflow waits for `/run done`. Cleanup is a step of its own: when it cannot finish, the workflow stops and tells you what is left.
- **Code competitions** — the submission notebook runs offline from a private weights dataset; both are **protected** and never cleaned up.
- **Failures** — a failed training or review sends the solver back (2 more attempts by default), then the round is abandoned. N rounds without a better score (default 3) force new research; N more stop the workflow and ask you. Reaching rank 1 stops it (configurable). The final deadline stops it.

### Waiting and resuming

Waiting costs no model calls: a sleeping step has a **checker** (Kaggle kernel status, Kaggle submission score, SSH marker files, a command, or a time) run on a **timer inside Pi**. When a job finishes, the next agent is woken. While your own turn is running, agents are not started; the timer looks again shortly.

**Nothing runs while Pi is closed.** When Pi starts again, overdue checks run at once and, with autoloop on, the workflow continues. A step that was running when Pi closed runs again (told it was interrupted), unless its valid result had already been written. One Pi window drives a workflow at a time (lock with heartbeat); others can read `/run status`.

### Adopting a running competition

When the repository already holds work (code, notebooks, weights, submissions, notes, `wandb/`), `/init` lists it with plain code in `.pi/competition/adopt-inventory.json`. `/run start` then collects facts with code (git history, Kaggle submission history) and the agents fill `docs/` and rebuild the proposals from them — marking sources, writing "not found" instead of guessing, never changing your files.

### Settings

- `.pi/competition/resources.md` — your training resources and limits **in words** (SSH hours, Kaggle quota, Colab, storage retention); the planner reads it every round.
- `.pi/competition/workflow.json` — numbers the engine needs: `debateTurns` (2), `discussionCheckHours` (6), `noImprovementRounds` (3), `maxStepRetries` (2), `maxFixAttempts` (2), `stopAtRank1` (true), `finalPhaseHours` (48), `defaultCheckEverySec` (900), `maxCheckErrors` (6).

## Limits

- Nothing runs while Pi is closed (no OS scheduler or background runner yet).
- Durability is per step: a step interrupted mid-way runs again; agents are told to check what they already did, but external effects of a half-finished step are their responsibility (submissions carry an idempotency key and are checked on the platform first).
- One agent works at a time (discussion checks run between steps).
- Resource limits in `resources.md` are guidance for the planner, not enforced by code; the recorded usage helps it reason.
- Browser tab isolation between agents is instruction-based.
- The agents' external actions (Kaggle API, SSH, MinIO, W&B, submissions) are done by the agents through their tools and are only as reliable as those tools and credentials. The automated tests use fake agents and fake commands; one real step (the planner) was verified through the real subagent package and model.

## Develop

```bash
npm install
npm run check      # tsc --noEmit
npm test           # unit tests: /init, adopt detection, engine (whole rounds, crashes, retries, Colab,
                   # cleanup, fixes, stop conditions, quotas, discussions, checkers, lock), checkers, charts
npm run e2e        # real pi processes in a throwaway project: /init, and the workflow end to end with
                   # fake agents (start, /step, /autoloop, Colab /run done, Progress.md, stop)
```

```
extensions/index.ts      Pi glue: /init, required-package warning
extensions/workflow.ts   Pi glue: /run, /step, /autoloop, timer, lock heartbeat, status bar, subagents:run
src/engine/              state, journal, lock, step types, checkers            (no Pi imports)
src/workflow/engine.ts   the workflow: steps, transitions, retries, waiting, stop conditions
src/workflow/tasks.ts    the task each agent receives
src/workflow/results.ts  the JSON result contract per step
src/workflow/progress.ts docs/Progress.md and its SVG charts
src/workflow/config.ts   workflow.json
src/init.ts, adopt.ts    /init, earlier-work detection
templates/agents/        the eight agents /init copies
templates/prompts/       optional prompts (/brief, /plan, …) for working by hand
templates/competition/   resources.md, proposal template
```

## License

MIT
