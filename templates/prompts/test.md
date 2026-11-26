---
description: Verify the current solution against the rules and edge cases
argument-hint: "[area to focus on]"
---
Verify ${@:-the current solution}.

- Run every existing test and check: build, lint, sample inputs, validation scripts.
- Add checks for the edge cases, limits (size, time, memory) and invalid input named in `COMPETITION.md`.
- Compare outputs with the required format exactly.

Report what passed, what failed (with the exact output), and the most likely cause of each failure.
Fix only clear bugs; ask me before larger changes.
