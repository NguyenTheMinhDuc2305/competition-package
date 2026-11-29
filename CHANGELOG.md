# Changelog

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
