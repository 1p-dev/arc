---
date: 2026-11-09
kind: learning
tags: [testing, vitest, dev-box]
---

# Vitest's on-disk module cache served an edited file's old code

On 2026-11-09, `runtime/src/agents/skills/tools/skill-body.ts` was edited while a long `vitest related` run was going in the same worktree. A later `npx vitest run` of `skill-body.test.ts` failed against the old function. A test that printed `formatSkillBody.toString()` showed vitest was running the pre-edit transform, while `tsx` loaded the new code from the same path.

The cause is `experimental.fsModuleCache`, which `runtime/vitest.performance-config.ts` turns on by default (`runtime/node_modules/.vitest-cache`). It did not see the edit.

- **Symptom:** a test fails as if your edit were not there, while the typecheck and a direct `tsx` import agree with the edit.
- **Fix for the run:** `PLAYER_ONE_VITEST_FS_MODULE_CACHE=0 npx vitest run <files>`. With it off, the same 23 files passed (258 tests).
- **Suspect results:** any run that overlapped edits to its own sources. A green from such a run may be testing old code too, not only a red.
