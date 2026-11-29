# DESIGN — Durable multi-agent competition workflow

Status: **design agreed in discussion; partly implemented.** This document is the reference for implementation.

| Implemented (v0.2.0) | Not implemented yet |
|---|---|
| `/init`: prompts, the eight agents, `resources.md`, proposal template, `.gitignore` entries | The durable engine (state, journal, lock, steps, timers, checkers) |
| Detection of earlier work → `adopt-inventory.json` (§9.4) | The adopt step `r0.adopt` run by agents |
| Startup warning for missing required packages | `subagents:run` channel in the subagent package |
| | Workflow commands (`/run`, `/step`, `/resume`, `/autoloop`), training runners, submission, charts |

Language: the workflow and its documents may be written in any language; agent instructions will be written in English unless decided otherwise.

---

## 1. Goal and scope

- **Goal of every competition: reach rank 1** (final/private leaderboard). Every agent instruction states this, and every decision is judged by its contribution to closing the gap to rank 1.
- The workflow runs a competition end to end with as little human intervention as possible: understand the competition, prepare data, research and debate ideas, plan experiments, implement, train, review, submit, and learn from the result — then repeat.
- The system must always know **which step it is in**, so that closing Pi, a crash, or exhausted quota leads to **resuming**, not restarting or stopping.

Out of scope (for now): running without Pi open (OS scheduler / background runner), multi-machine coordination, automatic credential rotation.

---

## 2. Prerequisites and package boundaries

Installed beforehand (assumed, checked at startup with a warning if missing):

| Package | Provides |
|---|---|
| `custom-multi-account-package` (repo `multi-account-package`) | Account pools; automatic failover to the next account; sessions stay on the new account (no load balancing) |
| `custom-pi-subagent-package` (repo `pi-subagent-package`) | Persistent per-agent sessions per project, `/agents`, `/agent-model`, per-agent `mcp:` (BrowserMCP), agent discovery from `<project>/.pi/agents/` |
| BrowserMCP configured in Pi (`browsermcp` server) | Browsing for agents that declare `mcp: [browsermcp]` |

Responsibilities:

| Package | Responsibility |
|---|---|
| **competition-package** | `/init` (prompts + agents + gitignore), the durable engine (`src/engine/`, competition-agnostic), the competition workflow (`src/workflow/`), timers, checkers, commands |
| **subagent package** | Run one agent well. **Needed change:** a `pi.events` channel (e.g. `subagents:run`) so the engine can run an agent directly and receive a structured result, instead of asking the main model to call the `subagent` tool. Also: warn when `.pi/agents/` exists in an untrusted project |
| **multi-account package** | No change |

Agents are copied by `/init` into `<project>/.pi/agents/` (editable per competition). The project must be trusted for Pi to load them.

---

## 3. Agents

All agents keep their own persistent session (they remember their earlier rounds) and share knowledge only through files (section 6). All instructions include the rank-1 goal.

| Agent | Responsibilities | Tools (indicative) |
|---|---|---|
| **scout** | Read the competition page (brief, rules, metric, timeline, prizes, submission limits, code-competition constraints); **download and process data**, upload data to MinIO; write `docs/Overview.md`, `docs/Data.md` (with visualizations); **monitor discussions** on a schedule (new threads, replies to our questions); **post questions** on behalf of any agent (after checking for duplicates and without revealing our approach) | BrowserMCP, read, bash, MinIO client |
| **researcher** | Propose directions (proposals) likely to close the gap to rank 1, grounded in sources, past insights and discussions | BrowserMCP, read |
| **critic** | Debate the researcher's proposals **before** anything runs: rule violations, leakage/validation risks, duplication of tried or rejected ideas, feasibility vs. resources and time, weak expected gain, weak sources, missed directions | read, BrowserMCP |
| **planner** | Choose which proposals to run and **reject** unpromising ones (with reasons); choose the training location using `resources.md` and recorded usage; decide whether a previous weight is reused as input | read |
| **solver** | Implement the experiment; training code logs to W&B; push code to GitHub and record the commit | read, edit, write, bash |
| **trainer** | Run and monitor training on SSH or Kaggle (Kaggle API); prepare Colab notebooks; download results to local; clean up remote resources | bash, SSH, Kaggle API |
| **reviewer** | After training: correctness, leakage, validation, overfitting (especially to the public LB), submission format, rules; writes insights into the proposal | read, W&B API |
| **submitter** | Submit autonomously within limits, wait for the score, report results and rank; for code competitions build the offline submission notebook | BrowserMCP / platform API, Kaggle API |

Critic vs reviewer: critic judges **ideas before running** ("worth trying?"); reviewer judges **results after running** ("correct and trustworthy?").

---

## 4. Workflow

### 4.1 Round 0 — understand the competition (once)

```text
scout      → docs/Overview.md, docs/Data.md (+ visualizations), data → MinIO,
             current discussions
researcher ⇄ critic  (debate, ≤ 2 rounds)  → docs/PROPOSAL/*.md + debate handoff
planner    → selects the first proposal(s), rejects weak ones
```

No human approval of the plan.

### 4.2 Main loop — one experiment per round

```text
planner   → reads PROPOSAL/, Progress.md, debate handoff, scout reports, resources.md
            chooses/rejects proposals, training location, weight inputs
solver    → code (W&B logging) → GitHub commit
trainer   → SSH / Kaggle: run → ⏳ wait → download results to local → 🧹 clean up
            Colab: ⏸ human runs the notebook, places results locally
reviewer  → reviews local results + W&B → insights into the proposal
submitter → submits autonomously → ⏳ waits for score → reports → updates proposal + Progress.md
→ next round (planner)
```

Back edges:
- trainer → solver on runtime errors (bounded retries).
- reviewer → solver on serious defects.
- planner → researcher ⇄ critic when: no promising proposals remain, several rounds without improvement, or scout reports important news.

### 4.3 Scheduled (in parallel with the loop)

```text
scout → ⏰ periodically: new discussions, replies to our posted questions,
        questions requested by other agents; important changes → Overview.md + flagged for planner
```

### 4.4 Debate (researcher ⇄ critic)

Agents do not read each other's sessions; the debate is a shared file the engine passes back and forth (`.pi/competition/debate/rN.md`). Each turn only appends.

```text
researcher → drafts proposals + "Turn 1 – proposal"
critic     → "Turn 1 – critique" (per proposal: agree / object / request change, with reasons)
researcher → "Turn 2 – response" (defend, revise, or withdraw)
critic     → "Turn 2 – conclusion" + verdict per proposal
```

- Maximum turns: **2** by default (configurable).
- Verdicts: `accepted`, `revised`, `rejected` (with reason), `disputed` (planner decides after reading both arguments).
- Output: verdict recorded in each proposal file and summarized in `handoff/rN.debate.md` for the planner.

### 4.5 Proposal lifecycle

```text
proposed → (debate) → accepted | revised | rejected
accepted/revised → planned → running → done
planner may reject a not-yet-run proposal at any time (reason recorded)
```

Rejected proposals are kept (with reasons) to avoid re-proposing them without new evidence.

### 4.6 Human touchpoints

Only:
- ⏸ Training on **Colab**.
- ⏸ Failures the system cannot resolve: cleanup failed, result download failed, all accounts/resources exhausted, repeated step failure beyond the retry limit.

There is **no** approval of plans and **no** approval of submissions.

### 4.7 Stop conditions

| Condition | Behaviour |
|---|---|
| Rank 1 reached and held (or a target set by the user) | Stop, report |
| Daily submission limit reached | Sleep until the limit resets; experiments may continue |
| Approaching the deadline | Planner switches to final-submission selection |
| Several rounds without improvement, even after new research | Stop and ask the user |
| Repeated failures beyond limits | Stop that step, ask the user |

---

## 5. Data, code, results and credentials

### 5.1 Where things live

| Kind | Location |
|---|---|
| Code | **GitHub** (private repo) |
| Raw and processed data | **MinIO** |
| Weights used as **input** for further training | **MinIO** (treated as data) — uploaded only when the planner decides a later round needs them |
| Training results: weights, predictions, OOF, logs, metrics | **Local** machine |
| Training curves, metrics, visualizations | **W&B** (training only) |
| Submissions, docs, handoffs, workflow state | **Local** |

```text
MinIO <bucket>/<competition>/
├── data/raw/
├── data/processed/vN/
└── data/weights/rN-…/          (only when reused as input)

<project>/.pi/competition/runs/rN/   results downloaded from training
```

Local storage of weights can grow large; retention guidance (e.g. keep only the best rounds) is written in `resources.md`.

### 5.2 Credentials

- Not stored in the project, state, journal, docs or handoffs. Read at packaging time (e.g. from environment variables of the Pi process).
- Bundled per training run: MinIO, GitHub token, W&B API key.
  - **Kaggle:** a temporary **private dataset**, deleted after the run.
  - **SSH:** a temporary credentials file inside the run's temporary directory, deleted with it.
  - **Colab:** placeholders the user fills in (`MINIO_*`, `GITHUB_TOKEN`, `WANDB_API_KEY`).
- Bootstrap code never prints secrets; tokens are not embedded in displayed URLs or logged commands.
- Note: deleting the dataset/directory does not revoke the tokens; this residual risk is accepted.

---

## 6. Shared memory and handoffs

Agents never read each other's sessions. Knowledge is shared through files ("blackboard").

| Memory | Content | Visible to |
|---|---|---|
| Agent session | Its own reasoning, commands, trials across rounds | That agent only |
| `docs/` | Settled knowledge about the competition and progress | All agents and the user |
| `handoff/` | What one step hands to the next | Receiving agent (and the user) |

The engine does not reason; it routes the right files to the right agent and tells it what to read and where to write.

### 6.1 `docs/` (project root, **not committed** to GitHub)

```text
<project>/docs/
├── Overview.md        competition: problem, metric, timeline, prizes, rules, submission limits,
│                      code-competition constraints (internet, runtime, external data), links
├── Data.md            dataset description, structure, statistics, label distribution, missing values,
│                      leakage risks, with clear visualizations
├── Progress.md        chart of current rank over time, chart of score (CV and LB) over time,
│                      table of submissions, gap to rank 1
├── PROPOSAL/
│   └── proposalNN.md  one direction each: hypothesis, method, debate verdict, status,
│                      training location, results (CV/LB/rank), W&B link, insights, related proposals
└── assets/            generated charts and figures
```

| File | Written by |
|---|---|
| Overview.md | scout (updated when rules/timeline change) |
| Data.md | scout |
| PROPOSAL/proposalNN.md | researcher creates; critic/debate adds verdict; planner updates status/rejection reason; trainer/reviewer/submitter add results and insights |
| Progress.md | updated after every score (by submitter / engine) |

Charts are produced by scripts (e.g. matplotlib → PNG in `docs/assets/`) and embedded with a data table below each chart; LLMs do not draw charts by hand. Rank charts require recording our rank and the rank-1 score at every leaderboard check.

Proposal template:

```markdown
# Proposal NN: <title>

- Status: proposed | accepted | revised | rejected | planned | running | done
- Source: researcher, round N (references …)
- Debate: <verdict> — critic: "…"; researcher: "…"
- Hypothesis: …
- Method: …
- Training location: SSH | Kaggle | Colab
- Results: CV …, LB …, rank … → …  (W&B: <link>)
- Insights: …
- Related: proposals …
```

### 6.2 Workflow files (local)

```text
<project>/.pi/competition/
├── resources.md          training resources and limits, in natural language (user-written)
├── state.json            current state of all steps (atomic writes)
├── journal.jsonl         append-only log of every state transition
├── lock.json             which Pi process owns the run
├── handoff/rN.<step>.md  e.g. r4.research.md, r4.debate.md, r4.plan.md, r4.train.md, r4.review.md
├── debate/rN.md          debate transcript per round
├── requests/q-NNN.md     requests to scout (e.g. post a question)
├── discussions.json      posted questions and their reply status, last check time
└── runs/rN/              training results downloaded locally
```

`.gitignore` (written by `/init`): `docs/`, `.pi/competition/runs/`, `state.json`, `journal.jsonl`, `lock.json`.

### 6.3 Requests to scout

Any agent that needs to ask the community writes `requests/q-NNN.md` (question + context). The engine assigns it to scout, which checks for duplicates, writes a public-safe question (no code, scores or approach details), posts it, and records it in `discussions.json` for scheduled reply checks.

---

## 7. Training

### 7.1 Resources (`resources.md`, natural language)

The user describes limits in prose, e.g.:

```markdown
## SSH server (gpu-1)
- 1× A100 40GB, shared. Only 22:00–07:00 on weekdays; all day on weekends.
- At most 2 concurrent jobs, each ≤ 6 hours.

## Kaggle
- At most 30 GPU hours per week; keep 5 hours in reserve for the final week.
- At most 2 concurrent sessions.

## Colab
- Only when a bigger GPU is needed or SSH/Kaggle are unavailable. Ask me; I run it.

## Local storage
- Keep weights of the best 3 rounds only.

## Discussions
- Check every 6 hours.
```

The planner reads it every round, together with **usage recorded by the engine** (hours used this week, running jobs per location). Limits are guidance for the LLM, not hard-enforced; the engine records real usage so the planner can reason correctly. Hard numeric caps can be added later if needed.

### 7.2 Locations

| Location | Who runs it | Flow |
|---|---|---|
| **SSH** | trainer, autonomously | temp dir `runs/rN-<id>/` + creds file → `git clone` commit → download data (and input weights) from MinIO → train (W&B) → ⏳ engine checks job → download outputs to local (rsync/scp) → verify → 🧹 delete the whole temp dir (code, data, creds, caches, checkpoints, `wandb/`) |
| **Kaggle** | trainer, autonomously, **Kaggle API** | temp private dataset with creds + kernel containing **only a bootstrap** (read creds → clone → download from MinIO → train with W&B → write outputs) → ⏳ engine checks kernel status → **download kernel output to local** → verify → 🧹 delete kernel and creds dataset |
| **Colab** | **the user** | trainer generates a notebook with placeholders and a final step zipping results, plus instructions → ⏸ user fills credentials, runs it, downloads the zip into `runs/rN/` → `/run done rN.train` → engine verifies files |

Rules:
- **Download and verify before cleanup.** Never delete remote resources before results are downloaded and readable. Download failure: retry, then stop and ask the user (no cleanup).
- Cleanup is a **mandatory step** with its own state: it runs after success, failure or cancellation; it resumes after a crash before anything else; if it fails, the workflow stops and reports. `/run status` lists resources not yet cleaned up.
- Kaggle kernels used for training need internet enabled (MinIO, GitHub, W&B).

### 7.3 W&B (training only)

| Field | Value |
|---|---|
| project | competition name |
| run name | `rN-pNN-<location>` |
| tags | `proposal-NN`, `round-N`, `<location>` |
| config | commit, proposal, hyperparameters, location |

Logged: train/valid loss, competition metric and auxiliary metrics, visualizations (confusion matrix, prediction plots, error samples, feature importance). The trainer records the run link in the handoff and the proposal; reviewer and planner read W&B through its API. If competition rules restrict sharing data, log aggregate charts only, no raw samples (scout records the rule in `Overview.md`). W&B failures must not lose results: primary results are always downloaded locally.

---

## 8. Submission

The submitter submits **autonomously** and reports results.

Common steps: check file format → check remaining daily submissions (from rules) → submit with an **idempotency key** → ⏳ sleep until the score is available → report CV, LB, CV–LB gap, our rank, the rank-1 score, remaining submissions → update the proposal and `Progress.md`.

### 8.1 File-upload competitions

Submission file from local results; submitted through the platform API or BrowserMCP.

### 8.2 Code competitions

| | Training kernel | Submission notebook |
|---|---|---|
| Internet | on | usually **off** (per rules) |
| W&B | yes | **no** |
| MinIO / GitHub / credentials | yes (temp dataset) | **no** |
| Weights and code from | MinIO, GitHub | **private Kaggle dataset** attached to the notebook |
| After completion | download, then delete | **never deleted** (protected) |

- Kaggle may re-run the submission notebook on hidden test data for the private leaderboard; deleting the notebook or its weight dataset could break the submission. They are recorded as **protected resources** that cleanup never touches, at least until the competition ends and final results are known.
- Steps: package required weights (from local) into a private dataset (protected) → create an offline inference-only notebook → dry-run on sample data within the runtime limit and format → submit → ⏳ wait for score → report.
- Residual risk accepted: weights remain on Kaggle (private) during the competition.

### 8.3 Duplicate protection

Before submitting, the idempotency key is stored with status `submitting`. On resume, a step found in `submitting` **checks the platform** for an existing submission before submitting again; if it cannot verify, it stops and asks the user.

---

## 9. Durable execution (borrowed ideas, own implementation)

Ideas borrowed from durable execution (e.g. `@earendil-works/pi-durable`), implemented as a small engine in `src/engine/` on top of the existing Pi CLI + subagent package. `pi-durable` itself is **not** used (it is a separate, experimental runtime).

Durability is at **step** level, not per model/tool call: a crash during a step re-runs that step (the agent's persistent session helps it see what it did).

### 9.1 Principles

| Principle | Implementation |
|---|---|
| Write before acting | Every transition is appended to `journal.jsonl` and written atomically to `state.json` |
| Stable step keys | `r1.brief`, `r4.debate`, `r4.train`, `r4.cleanup`, `r4.submit` … — resume recognises completed steps by key |
| Recorded outputs | A step is `done` only when its output files exist and are recorded; resume never re-runs a `done` step |
| Idempotency | External effects (training jobs, dataset creation, submissions) carry a stored key; resume checks the external system before repeating |
| Lock | `lock.json` with PID and heartbeat; another Pi window only observes; stale locks are taken over |
| Workflow version | Stored in `state.json`; resume refuses an incompatible workflow version |
| Bounded retries | Per step, with backoff; then `failed` and the user is asked |

### 9.2 Step states

```text
pending → running → done
            ├─► failed ──(retry ≤ N)──► running
            ├─► sleeping (nextCheckAt, deadline, what to check) ──► running
            ├─► waiting_user (Colab, unresolved failure) ──► running
            └─► blocked (all accounts exhausted, resource unavailable) ──► running
```

Crash recovery:

| Crash point | Found on resume | Action |
|---|---|---|
| Before `running` recorded | `pending` | Run normally |
| During agent work | `running`, lock stale | Re-run the step; the agent is told to check previous work first |
| Output written, `done` not recorded | `running`, output present | Validate the output; mark `done` without re-running |
| External effect started | `running` with idempotency key | Check the external system before repeating |
| During cleanup | cleanup step not `done` | Continue cleanup before anything else |

### 9.3 Timers (option A: inside Pi)

Waiting costs no model calls: checkers are plain code.

- While Pi is open, the engine sets **one timer** to the earliest `nextCheckAt` among `sleeping` steps.
- When due, it runs the step's **checker** (read-only): SSH job status/output markers, Kaggle kernel status (API), leaderboard score, discussion updates.
  - Not finished: log, schedule the next check.
  - Finished or failed: move the step to `running` and wake the agent with the result.
  - Past `deadline`: `failed` or `waiting_user`.
- The engine waits for the main session to be idle before waking an agent, so it does not interrupt the user.
- On Pi start: overdue checks run immediately (catch-up), and a short status notice is shown.
- Limitation: nothing runs while Pi is closed; reopening catches up. An OS scheduler (Windows Task Scheduler running `pi -p "/resume"`) can be added later without changing the engine.

### 9.4 Adopting a running competition

When `/init` is added to a repository where the competition is already under way, the workflow starts from what exists instead of from scratch.

1. **Detection — `/init`, plain code, no LLM** (implemented). Before copying anything, `/init` scans the repository (bounded walk, tool folders skipped) for code/notebooks, notes (e.g. `COMPETITION.md`, `PLAN.md`), existing `docs/`, weights, submission files, tracking folders (`wandb/`, `mlruns/`) and git history, and writes `.pi/competition/adopt-inventory.json`. It changes none of the user's files. Commits alone do not count as competition work.
2. **Adopt step `r0.adopt` — agents, durable** (planned). Started by the user (`/run start`), not automatically, because it costs tokens and time. The engine first collects structured facts with code (`git log`, submission history through the Kaggle API, W&B runs, file listing) and hands them to the agents, so numbers come from data, not from the model:
   - scout → `Overview.md`, `Data.md`, `Progress.md` (past scores from the submission history; rank history is only accurate from adoption onwards, since platforms rarely keep past ranks); uploads data to MinIO if missing;
   - researcher → rebuilds `PROPOSAL/` from past experiments (`done` with results and insights; unfinished ones `running`/`proposed`);
   - critic → checks the rebuilt proposals and insights;
   - planner → continues at round N+1.
3. **Rules**: never overwrite user files (only fill gaps); record the source and confidence of every inferred fact; write "not found" instead of guessing; re-running only adds, never duplicates. Remote resources not created by the workflow are listed, never deleted automatically. Old code-competition submission notebooks are added to the protected resources.

### 9.5 Commands (planned)

```text
/init                 copy prompts and agents into the project, write .gitignore entries
/run start            start a run for the current competition
/run status           current step, completed steps, sleeping steps and next check times,
                      waiting-user items, resources not yet cleaned up, protected resources
/step                 run exactly one next step
/resume               continue from where it stopped
/autoloop             run continuously until a stop condition
/run done <step>      confirm a user-run step (e.g. Colab training)
/run retry <step>     re-run a step (previous output marked stale)
```

---

## 10. Implementation order (proposed)

1. **subagent package:** `subagents:run` `pi.events` channel with structured results; untrusted-project warning. Tagged release.
2. **competition-package v0.2.0 (done):** `/init` copies agents to `.pi/agents/` and workflow files, writes `.gitignore` entries, detects earlier work; startup check for required packages; CRLF test fixed.
3. **Engine:** state/journal/lock, step state machine, handoffs, `/run start|status`, `/step`, `/resume`.
4. **Agents and workflow:** scout, researcher ⇄ critic debate, planner, solver, reviewer; `docs/` structure and chart scripts.
5. **Training:** SSH and Kaggle (API) runners with checkers, download-then-cleanup, Colab handoff; W&B conventions.
6. **Submission and loop:** idempotent submission (file and code competitions, protected resources), leaderboard checker, `Progress.md` charts, scheduled discussion checks, `/autoloop` with stop conditions.

Each stage ships with tests and a version tag.

---

## 11. Open questions

- Exact agent instruction texts and per-agent models/thinking levels.
- Platform APIs per competition site (Kaggle API is decided; Zindi and others likely via BrowserMCP).
- Hard numeric caps for resources (currently natural-language guidance only).
- Debate turn limit per competition (default 2).
- Retention policy for local weights and how `docs/` is backed up (it is not committed).
- Browser tab isolation for parallel browser-using agents is still instruction-based in the subagent package.
