# Project Account pools card wording aligned with session-pool-rule

**Date:** 22 Dec 2026
**Scope:** `ui/src/components/projects/ProjectAccountPoolsCard.tsx`, `ui/src/test/project-account-pools.test.tsx`

## What it does

Updates the copy and `inheritTarget` on `ProjectAccountPoolsCard` to match `runtime/src/agents/routing/session-pool-rule.ts` (`effectiveAllowedPoolsForProject`, Rules 3 and 4):
- Drops "new" from the card subtitle so it covers existing chats without their own pool as well.
- When a default pool is chosen or any allowed pool is ticked, updates the Default pool helper sentence to state that an agent's own pool applies only if the project allows it (while keeping the unconfigured sentence when neither is set).
- When a non-default pool X is chosen with no explicit allowed list, labels Allowed pools `X only` (never `Default Pool + X`) and explains that agents may use only X without asking.
- When allowed pools are ticked and no default pool is chosen (whether or not Default Pool is ticked), names the first allowed pool in both the tip (`data-project-default-outside-allowed`, preserved for `ui/e2e/account-pools-project.spec.ts`) and the dropdown's Inherit row.

## Traps

- The first allowed pool follows `savedAllowedPools[0]` when `dirty` is false (so unticking and reticking a pool without making the card dirty still reflects the saved order on the server) and `allowedPools[0]` when `dirty` is true (because `handleSave` writes the draft `allowedPools` order).
