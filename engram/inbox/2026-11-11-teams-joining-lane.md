# Teams: joining the runtime and the page (2026-11-11)

The runtime foundation and the page were built by two lanes and reviewed apart. The joining lane made the changes that cross the two and checked the seam end to end. Records of the halves: [teams-runtime-foundation](2026-11-11-teams-runtime-foundation.md), [teams-page](2026-11-11-teams-page.md); the reference page is `docs/technical/subsystems/teams.md`.

## What changed

- **The fresh check counts teams.** `runtime/src/backup/fresh-check.ts` reads a `teams` store (census key `table:1p.db:teams`) through `listTeamRecords()`, never SQL of its own, because `teams/store.ts` is the only reader of those tables (`teams/store.one-owner.test.ts`). A new `FreshCheckStore` member touches six places: the runtime union (`backup/full-contracts.ts`), the UI mirror (`ui/src/gateway/backupContracts.ts`, held by `full-contracts.ui-parity.test.ts`), `FRESH_STORE_WORDS` in `ui/src/gateway/backupWords.ts` (exhaustive, so the UI type-check fails without it), a row in the `backup-restore` skill (`backup-skills.test.ts`), the list of what makes an instance in use in the `backup-router` skill (no test holds that one), and the store lists in the tests that build a fresh-check world (`backup-fresh.test.ts`, `backup-full-restore-builtins.test.ts`, `backup-import-background.test.ts`, and the UI's `restore-state.test.ts`). A test world that leaves a store out falls through to the live reader, so give every world the new store.
- **New team is safe to resend.** `teams.create` takes a caller-minted lower-case UUID; the dialog mints one with `newTeamId()` as it opens (derived state at render, not an effect) and sends it with every submit from that opening.
- **A blank team id reads.** `teamNotFound` in `teams/read.ts` says "A team id cannot be blank." with `team_not_found`, for every method that names a team.
- **Add member sends no position.** The page counted one past the highest; the runtime refuses a position past 100,000 and puts a member sent without one last within it, so the page leaves the place to the runtime.

## What bit

- **The page cannot see an agent's profile.** The runtime refuses a member whose agent profile is `public` even when it is not sandboxed (`teams/eligibility.ts`). The UI's `AgentEntry.profile` is the `agents.profiles` capability card (role worker, coordinator or orchestrator), not the agent profile id from `agent_profiles`, and nothing in `agents.list` carries that id. So the Add member picker (`canBeTeamMember` in `ui/src/pages/teams/team-members.ts`) excludes sandboxed and system agents only, and a public agent that is not sandboxed is offered and then refused with the runtime's sentence, shown as a toast.
- **A UI test of a runtime-owned value reads the runtime through `import.meta.glob`** (`ui/src/test/team-limits.ui-parity.test.ts`, as `known-ui-routes.test.tsx` does). Assert the glob found exactly one module rather than `it.runIf` on it, or a moved file skips the comparison silently.
- **A skill change needs its guard test in the scoped run by name.** `backup-skills.test.ts` reads the skills from disk, so no import graph or diff list finds it.
