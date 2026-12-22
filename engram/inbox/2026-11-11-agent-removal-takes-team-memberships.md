# The one removal takes an agent's team memberships

**Date:** 2026-11-11. Builds on the one door (an internal note) and the teams foundation's `forgetAgentTeamMemberships` (`runtime/src/teams/forget.ts`, f715589360).

`removeAgentRecord` (`runtime/src/agents/agent-record/remove.ts`) has a `team_memberships` place, after `profile_row`. It calls the teams module's own `forgetAgentTeamMemberships`, which removes the agent's member rows, clears every `reportsTo` that named it and announces each team it changed. So every delete path (the teardown, the `agents.delete` RPC, the removal of an imported agent and the CLI) takes the agent out of its teams at once, rather than at the next boot's sweep. A new agent of the id joins none of its predecessor's teams, and a member that reported to the removed agent reports to nobody.

The teams boot sweep (`sweepTeamMembershipsOfUnregisteredAgents`) stays: it catches an agent an older image or a hand edit removed.

Tests: `remove.test.ts` removes an agent from a team in which another member reports to it, and pins the place's note and the cleared `reportsTo`; the shared seed (`stored-record.test-helpers.ts`) now gives every seeded agent a team, so each delete path's test sees the memberships go.
