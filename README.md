# custom-competition-package

A competition kit for [Pi](https://pi.dev). `/init` copies into the repository you are working in, where you edit them per competition:

- **prompts** (`.pi/prompts/`), which become commands (`/brief`, `/plan`, `/solve`, …);
- **competition agents** (`.pi/agents/`): scout, researcher, critic, planner, solver, trainer, reviewer, submitter, run by [custom-pi-subagent-package](https://github.com/NguyenTheMinhDuc2305/pi-subagent-package) with their own persistent sessions, models/accounts and BrowserMCP;
- **workflow files** (`.pi/competition/`): `resources.md` (your training resources and limits, in words) and the proposal template.

The durable multi-agent workflow (rounds, debate, training on SSH/Kaggle/Colab, autonomous submission, timers, resume) is designed in [DESIGN.md](DESIGN.md) and **not implemented yet**. Today you run the agents yourself, e.g. "Use scout to read the competition page and write docs/Overview.md".

## Install

The workflow assumes these two packages are installed first (Pi warns at startup when one is missing):

```bash
pi install git:github.com/NguyenTheMinhDuc2305/multi-account-package@v0.3.1
pi install git:github.com/NguyenTheMinhDuc2305/pi-subagent-package@v0.3.2
pi install git:github.com/NguyenTheMinhDuc2305/competition-package@v0.2.0
```

The scout, researcher, critic and submitter browse with BrowserMCP: configure an MCP server named `browsermcp` (`pi mcp add browsermcp -- npx -y @browsermcp/mcp@latest`).

Requires Pi 1.6 and Node ≥ 22.19.

## `/init`: put the kit in your repo

Run it from the repository's folder:

```text
/init               copy the files that are not there yet
/init --dry-run     show what it would do, write nothing
/init --force       also replace files you edited (each old version is kept as <name>.md.bak)
```

It also adds the workflow's local-only paths to `.gitignore`: `docs/` (shared docs), `.pi/competition/runs/` (training results), and the workflow state files. They stay on your machine.

### A competition that is already running

When the repository already holds work (code, notebooks, weights, submission files, notes like `COMPETITION.md`/`PLAN.md`, `wandb/`), `/init` lists that evidence in `.pi/competition/adopt-inventory.json`. Detection is plain code, no model. Reading it and filling `docs/` from it is the agents' job (the planned adopt step; until the engine exists, ask the scout and researcher to do it). Nothing of yours is changed.

| File in `.pi/prompts/`, `.pi/agents/`, `.pi/competition/` | What `/init` does |
|---|---|
| missing | copies it |
| same as the package's | nothing |
| edited by you | **keeps it** (only `--force` replaces it, after a backup) |
| your own extra prompts | never touched |

Pi loads a project's prompts, and the subagent package loads its agents, only for a **trusted** project. After the first `/init`, run `/trust` and then `/reload` (Pi may also ask you to trust the project when it starts). From then on, `/init` reloads by itself. `/agents` then lists the competition agents as `(project)`; the project's `scout` and `reviewer` replace the subagent package's own.

Commit `.pi/prompts/` and `.pi/agents/` with the repository if your team should share them.

## The agents

Every agent's instructions state the goal: **rank 1 on the final leaderboard**. Agents never read each other's conversations; they share knowledge through `docs/` and handoff files (see DESIGN.md §6).

| Agent | Role | Browser |
|---|---|---|
| scout | Competition page, rules, data (download, process, MinIO), discussions, posting questions for other agents | yes |
| researcher | Proposals likely to close the gap to rank 1 | yes |
| critic | Debates proposals before anything runs | yes |
| planner | Chooses and rejects proposals, training location, weight reuse | |
| solver | Implements experiments (W&B logging), pushes to GitHub | |
| trainer | SSH / Kaggle (API) training, Colab notebooks for you, download then clean up | |
| reviewer | Checks results: validation, leakage, overfitting, rules | |
| submitter | Submits within limits, reports score, rank and gap to rank 1 | yes |

## The prompts

| Command | Purpose |
|---|---|
| `/brief [url or file]` | Read the brief and rules, write `COMPETITION.md`: goal, scoring, rules, deadlines, submission format, open questions |
| `/plan [time available]` | Plan milestones from `COMPETITION.md` into `PLAN.md`, highest score and lowest risk first |
| `/solve [task]` | Work on one task (default: the next item in `PLAN.md`) until it is verified |
| `/test [area]` | Run and extend the checks: edge cases, limits, exact output format |
| `/review [focus]` | Judge the work against the scoring criteria and rules, without changing files |
| `/research [topic]` | Research with whatever web tools are available, primary sources first, with URLs |
| `/submit` | Build the submission and the final checklist; stops before submitting |

They are starting points: edit them in each repository, or change the package's defaults in `templates/prompts/` (every `.md` file there is copied by `/init`, so new ones are picked up too). Prompt syntax: `$1`, `$@`, `${@:-default}` (Pi's prompt-template docs).

`/brief` and `/research` read web pages only when the agent has a web tool. To give agents a browser, add an MCP server yourself, for example [Browser MCP](https://browsermcp.io):

```bash
pi mcp add browsermcp -- npx @browsermcp/mcp@latest
```

## Develop

```bash
npm install
npm run check      # tsc --noEmit
npm test           # unit tests
npm run e2e        # real pi in a throwaway project + fake model (no account needed)
```

The e2e run checks `/init` (dry run, create, up to date, keep edits, `--force` with backup) for prompts, agents and workflow files, the `.gitignore` entries, that the copied prompts are commands and the repository's edited version is what runs, that the package adds no tool of its own, the required-package warning, that custom-pi-subagent-package (in a sibling folder) lists the copied agents as project agents, and the detection of earlier work.

```
extensions/index.ts     Pi glue: /init, required-package warning
src/init.ts             plan / copy / report / .gitignore for /init   (no Pi imports)
src/adopt.ts            detect earlier work in a repository           (no Pi imports)
src/prereqs.ts          required packages                              (no Pi imports)
templates/prompts/      the prompts /init copies
templates/agents/       the competition agents /init copies
templates/competition/  resources.md, proposal template
scripts/e2e.mjs         end-to-end check
DESIGN.md               the durable multi-agent workflow (design, not implemented)
```

## License

MIT
