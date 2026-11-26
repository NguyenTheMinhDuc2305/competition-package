---
description: Work on one task or problem until it is verified
argument-hint: "[task or problem]"
---
Task: ${@:-the next unchecked item in PLAN.md}

1. Restate the task and its acceptance criteria, from `COMPETITION.md` and `PLAN.md`.
2. Read the relevant code before changing anything.
3. Implement the smallest complete solution.
4. Verify it: run the tests, sample inputs or checks that prove it works; add tests where they are missing.
5. Update `PLAN.md`: check the item and note anything left over.

Stay within the rules in `COMPETITION.md`. Report what you changed and how you verified it.
