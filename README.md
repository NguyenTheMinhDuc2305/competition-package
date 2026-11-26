# pi-competition-package

A competition kit for [Pi](https://pi.dev): ready-made prompts that `/init` copies into the repository you are working in (`.pi/prompts/`), where they become commands (`/brief`, `/plan`, `/solve`, …). Edit them there, per competition.

## Install

```bash
pi install git:github.com/<you>/competition-package      # from GitHub
pi install F:\PROJECTS\Custom-PI\competition-package       # from this folder (edits apply after /reload)
```

Requires Pi 1.6 and Node ≥ 22.19.

## `/init`: put the prompts in your repo

Run it from the repository's folder:

```text
/init               copy the prompts that are not there yet
/init --dry-run     show what it would do, write nothing
/init --force       also replace prompts you edited (each old version is kept as <name>.md.bak)
```

| File in `.pi/prompts/` | What `/init` does |
|---|---|
| missing | copies it |
| same as the package's | nothing |
| edited by you | **keeps it** (only `--force` replaces it, after a backup) |
| your own extra prompts | never touched |

Pi loads a project's prompts only for a **trusted** project. After the first `/init`, run `/trust` and then `/reload` (Pi may also ask you to trust the project when it starts). From then on, `/init` reloads by itself.

Commit `.pi/prompts/` with the repository if your team should share the prompts.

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

The e2e run checks `/init` (dry run, create, up to date, keep edits, `--force` with backup), that the copied prompts are commands, that the repository's edited version is what runs, and that the package adds no tool of its own.

```
extensions/index.ts     Pi glue: /init
src/init.ts             plan / copy / report for /init      (no Pi imports)
templates/prompts/      the prompts /init copies
scripts/e2e.mjs         end-to-end check
```

## License

MIT
