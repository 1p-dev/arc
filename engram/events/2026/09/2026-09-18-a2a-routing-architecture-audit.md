> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A architecture audit: assignments, channel routing and execution entry points

## Scope and outcome

The operator asked for an architectural check after the attachment and two-way conversation design, specifically whether multiple agents can be assigned to multiple channels and whether another major piece had been missed. Reviewed the isolated `lane/a2a-sharing` source based on `f4fcbe895c7bf9d698362c921cd305d021bb62c8`, with the planning commits through `7123edd24`; no live deployment was inspected. This is source/design evidence, not proof of working remote dispatch. Fold was searched across routing/bindings, registration/projects and execution/automation, then again for flow ownership and assignment surfaces.

The existing assignment model can support the required cardinalities, but adding a remote roster row alone cannot make the feature work. The important gaps are distinct peer versus per-agent grant identity, immutable per-conversation return routing, several local-only execution entry points, a remote job lifecycle bridge, and flow/sandbox admission behavior. The internal plan now makes these explicit.

## Existing mechanisms verified

- `runtime/src/routing/resolve-route.ts` resolves structured channel/account/peer/thread/guild/team/role bindings to one agent/session, with binding project metadata. Matching occurs in specificity tiers with the first eligible match within a tier. It is not a fan-out subscription list. Invalid target handling has a dropped-route mechanism; do not rely on the older config-bindings skill's broad fallback description as the final authority. Existing delivery bindings and the legacy direct-resume probe provide scoped session continuity, but neither is a complete A2A conversation mapping.
- `runtime/assets/skill-data/config-bindings/SKILL.md` documents `route`, `acp` and `delivery` shapes. Route `projectId` stamps a newly created session without overriding a later operator project move. Delivery bindings carry a session/destination rather than an agent match. Do not assume every binding is the same shape or overload an ordinary delivery binding into a multi-peer remote-session map.
- `engram/concepts/projects/projects.md` and registration authority describe existing many-to-many agent/project membership and authoritative `session_projects`. Project IDs are local to their instance; a remote-supplied ID cannot select local workspace or knowledge authority. An imported canonical agent can join multiple local projects without importing the publisher's project IDs or exposing those projects' contents.
- `runtime/src/config/zod-schema.agent-runtime.ts` currently defines `embedded` and `acp` runtime kinds. `ui/src/monitors/agents.ts` AgentEntry currently has identity/profile/sandbox fields but no remote execution identity. Registry/schema/projection/UI capability changes are required together; registration and dispatch eligibility remain separate claims.
- `runtime/src/auto-reply/reply/dispatch-from-config.ts` has a dedicated ACP dispatch path and an `inbound_claim` hook that returns before agent dispatch when handled. The 2026-09-14 deterministic inbound routing record distinguishes flow `handling` (observe/claim) from `inbound.routing` (conversation/deterministic). The operator's shared-chat ruling requires every accepted conversational message to interrupt/start a turn, so a generic flow claim cannot suppress that delivery.
- `runtime/src/agents/subagent-spawn.ts` performs project/sandbox checks and builds local model/workspace/system-prompt state before its `agent` gateway call. A remote target needs dispatch selection before local-only setup, while preserving the existing parent-child lifecycle, registration/project authority and quotas.
- `runtime/src/cron/isolated-agent/run.ts` resolves local workspace/model state and directly calls `runCliAgent` or `runEmbeddedPiAgent`. A gateway-only A2A hook would miss isolated scheduled execution. The existing local cron path includes trusted owner/elevation state that must never be forwarded to the peer.
- `runtime/src/agents/tools/jobs/task-spawn-worker.ts` claims the task, constructs a local workspace contract and task-link header, spawns the child, and expects local task completion tools to own authoritative outcomes. It suppresses generic final-text completion announcements. Remote workers cannot satisfy this unchanged; the local runtime must bridge authenticated A2A task outcomes to the existing local job services and keep ambiguous network acceptance from triggering duplicate execution.
- `runtime/src/agents/team-chat/target.ts` rejects sandboxed local teammate targets and explicitly tells callers to use their assigned channel. Sharing a sandboxed agent needs an external ingress preserving that boundary, not blanket removal of the teammate guard.

## Required assignment model

One authenticated peer can host several individually approved shared agents. Give each imported published agent a stable canonical local ID; keep grants per published agent rather than turning peer pairing into authority over every agent. One host agent may be shared with several peers, with isolated conversation mappings and independently revocable grants. Multiple source channels/accounts may target one remote agent, and different conversations within a channel may target different agents through existing deterministic route matching. Involving several agents in one work item uses existing explicit orchestration, not broadcast caused by duplicate bindings.

Keep channel access rules and local project admission before the remote hop. Channel assignment deliberately sends that channel's accepted content to the configured remote agent, while channel credentials remain on their owning instance. Keep the originating channel/account/peer/thread and local session/project attached to each remote conversation; proactive output must not use the agent's latest destination. Distinct projects/customers/threads cannot collapse into the exported main agent's existing private conversation. The host selects its own approved local scope. Rebinding affects new routing and must not misdirect late replies from already-bound work.

Remote/offline/revoked state must remain visible without local execution fallback or fallback to main. Profiles may refresh without changing canonical identity or grants. Use one remote adapter and a small runtime dispatch decision across actual callers, not A2A implementations copied into each channel and not a model-provider shim. Features can ship in the existing stages, but pickers/tools must derive supported operations honestly rather than offering a remote target in a path still hard-wired to local execution.

Execution ownership also distinguishes direct remote-agent chats from local teammate reception. Direct remote-agent output is the result of the host execution, so projecting it into the imported agent's local transcript must not call that same remote agent again. An actual teammate message delivered to a local agent is new input and must obey the operator's interrupt/turn rule. Human input executes through the agent's owning runtime; mirrored transcript records, streamed output and receipts cannot each create another run. Preserve this distinction through typed message provenance/correlation, not language checks, and do not add a hidden local relay model to represent an imported agent.

## Validation added to the plan

Test multiple agents per peer and multiple peers per published agent, channel/account/thread/project separation, scoped approvals, stable identity after profile refresh, exact return routes, late replies after rebinding, revocation/offline behavior, and unsupported assignment rejection. Exercise each real caller: direct chat, teammate, channel ingress, spawn/jobs, flows and cron. Job tests must include remote acceptance followed by a lost response, idempotent terminal outcome application and cancellation. Shared conversation tests must prove flow hooks cannot suppress the mandated interrupt/turn and sandboxed endpoints retain their original boundaries.

Only Markdown changed in this audit; validated links, LF and diff. No implementation tests or builds ran, and no production capability is claimed.

## Curation follow-up

No existing concept or dev-skill was changed. Related known nodes are an internal note, `engram/concepts/projects/projects.md`, `engram/concepts/decisions/agent-registration-authority.md`, `engram/concepts/projects/session-input-delivery.md`, and `engram/events/2026/09/2026-09-14-flow-deterministic-inbound-routing.md`. This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
