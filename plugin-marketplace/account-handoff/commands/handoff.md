---
description: Write HANDOFF.md so another Claude account can continue this session
---

Write a handoff so a different Claude account can pick up this exact session.

1. Finish only the step you are in the middle of. Do not start new work.
2. Write `HANDOFF.md` in the project root with these sections:
   - **Goal**: what the user asked for, in their words where possible.
   - **Done so far**: what is finished and verified.
   - **In progress**: the exact state of anything half-done, including half-edited files.
   - **Next steps**: ordered and specific enough to act on without rereading the whole conversation.
   - **Files touched**: paths, one line each on what changed.
   - **Commands**: anything to re-run or verify (builds, tests, servers).
   - **Open questions**: decisions still pending, and any assumptions you made.
3. Reply with one line: "Handoff written to HANDOFF.md".

$ARGUMENTS
