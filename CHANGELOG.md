# Changelog

## [0.1.0]

- `/init [--force] [--dry-run]`: copies the package's prompt templates into the repository's `.pi/prompts/`, where Pi loads them as project commands. Edited files are kept; `--force` replaces them after a `.bak` backup. Reloads Pi when the project is trusted, otherwise explains `/trust`.
- Starter prompts: `/brief`, `/plan`, `/solve`, `/test`, `/review`, `/research`, `/submit`.
- Unit tests and `npm run e2e` (real Pi, throwaway project, fake model).
