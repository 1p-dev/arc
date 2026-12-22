# Agent registration authority

A Player One agent exists only when a valid canonical `<state>/agents/<id>/agent.json` is projected into composed `agents.list`. Directories, profile metadata, allowlists, stale Project links, grants and session keys are not existence authorities. Rosters read registration per call and profiles are filtered through it.

Embedded-agent session creation, mutation, dispatch and teammate delivery recheck registration and Project membership. ACP is the deliberate exception; fresh ACP bootstrap belongs only to the canonical signed gateway device. Files-only migration preserves the legacy roster on any verification divergence and falls back to main only when the original roster is absent or empty. See an internal note and an internal note events.

Registration and dispatch eligibility are separate claims. A discovery surface must not present a registered principal as a teammate unless the same session authority can start it. Passthrough is a relay endpoint with no system prompt, active-tool floor, force-loaded skills or peer completion protocol; it is hard-rejected by teammate session authority and therefore must not appear as a dispatchable worker. Disk profile metadata cannot override that reserved role. The contradiction and options analysis are in an internal note.

Reconciled 2026-09-30: the September 25 D10 fix and September 26 approved follow-up supersede the September 21 stale workspace-row gap. `agents.delete` calls `forgetAgentWorkspaces` after pruning even with `deleteFiles: false`, logs cleanup failure, and removes the row before a recreated id registers another path; Forge step 6 now shares that helper instead of inline cleanup. Registration and file deletion remain distinct lifecycle operations. See an internal note.

Canonical execution kind must survive registration/config/mirror schemas: missing or unknown kind never defaults to local. Membership does not grant a resource principal; imported A2A agents resolve to `none`, with no local workspace, knowledge, tools or credentials, and remote jobs/cron/channels were cut. See an internal note and an internal note.
