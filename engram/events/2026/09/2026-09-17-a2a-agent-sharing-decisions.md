> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A agent sharing: agreed direction and human pairing

The operator agreed to A2A sharing of one particular Player One agent after discussing cross-instance agent communication, web widgets, other software and monitoring through webhooks. The implementation plan is an internal plan. This session researched the current architecture and recorded a plan; it did not implement, test or deploy the feature.

## Operator decisions

Use the external Agent2Agent (A2A) standard. Share a particular existing agent rather than an entire installation or its operator connection. Remote agents should be callable through the ordinary teammate experience, with channel, flow and scheduled-task integrations sharing one runtime transport rather than independent implementations.

Every new connection must pair through humans. A URL is the human-facing discovery/addressing mechanism and keys are managed by software. A short-lived one-time code is passed through the humans' existing WhatsApp/Telegram conversation, a phone call or another independent channel and checked against the pending request. Public discoverability never grants automatic access, including for an agent broadly offered for use. The operator explicitly corrected the earlier suggestion of a future open admission mode: human pairing always. Reconnection uses the previously approved identity.

Sharing is independent of sandboxing. The owner may publish a sandboxed specialist, an ordinary agent, or a main agent shared with themselves across instances. Existing agent skills, tools and knowledge define its capabilities; do not introduce another skills/tools configuration system inside sharing. Human pairing also applies to connections between instances belonging to the same person.

Public output should stay simple: replies for that conversation, deliberately attached files and basic status. Reasoning blocks, raw tool calls/results, internal system entries and operator events stay private. Separate remote conversations do not expose the existing main transcript, but they do not remove the main agent's configured knowledge or capabilities. Event filtering is not semantic prevention of private facts appearing in answer text.

## Architecture findings and proposed integration

The current gateway is an operator/node trust surface. Its credentials and broadcast interface are not an appropriate external-client interface. Channels already support flow handling and observation before agent dispatch. Generic channel replies suppress typed reasoning payloads but also have tool-result paths, so they are not a complete public projection.

Team chat deliberately uses explicit sends and replies. Capturing an arbitrary final assistant answer as an inter-agent callback was previously rejected. Preserve this boundary when introducing remote teammates. `runtime/src/agents/team-chat/target.ts` currently resolves local identities and refuses sandboxed team-chat targets; published sandboxed agents should remain reachable through their authorized external channel without weakening internal team restrictions.

The proposed architecture is one runtime A2A service with an inbound channel adapter and outbound remote-target dispatch. A published endpoint, an approved connection and a saved remote-agent reference have separate ownership. Local canonical agent registration must remain authoritative for local execution; a remote reference is not a fake local worker. Flows and scheduled tasks have different current invocation paths, so their adapters need work rather than being advertised as already supported by teammate integration.

Use one public projection for streaming, retained task/history reads, exported files and webhooks. Maintain locally owned routing and peer-scoped public identifiers. Existing local durable session-input delivery is a reuse seam, not a ready-made remote network outbox. Do not trust remote causal-hop metadata as the only limit on autonomous reply loops.

The planned first complete slice is publishing one agent, pairing two instances by URL and code, invoking it through `teammate`, and displaying its reply in the existing chat, with revocation and recovery. Exact protocol/SDK version and authentication profile remain implementation research; pairing UX is Player One-owned, not an A2A-standard handshake. Widget visitor admission remains explicitly unresolved, so approval of a widget application must not silently imply anonymous visitor approval.

## Follow-up scope corrections and delivery order

The operator explicitly added `spawn` and jobs: remote agents must be callable through job worker spawning too. The initial suggestion that distributed job execution was outside the requested scope is superseded. The operator agreed to starting with teammate basics and getting working parts in place before expanding. Keep spawn/jobs as a required later phase on the same target/transport foundation. `runtime/src/agents/tools/jobs/task-spawn-worker.ts` currently claims before spawning to prevent duplicate workers, and `runtime/src/agents/subagent-spawn.ts` owns the underlying local spawn path; the remote integration must preserve claim ownership across network ambiguity and recovery.

The operator requested a development plan in an internal plan when the design decisions are finished. The linked plan is currently a draft recording the agreement, not authorization to treat unfinished design as implemented. No executable code was changed.

Setup will mostly be performed by agents. Required product surfaces are a native management/listing toolset, a UI connections page that shows relationships and allows revocation, an A2A capability router skill, and small additions to the relevant nano skills so agents discover the capability. Detailed setup instructions belong in the on-demand router/skills rather than the force-loaded base prompt. Tools and UI should share one management service, with human code confirmation remaining an authenticated human action. Invoking a shared main agent must not confer its owner's sharing-management authority on the remote caller.

The operator then required proper UI chat widgets/cards and correct system types, explicitly rejecting bracketed synthetic user turns. Investigation found the current typed path in `runtime/src/sessions/system-entry.ts`, `runtime/src/gateway/system-entry.ts`, `runtime/src/agents/session-input/system-delivery.ts`, `ui/src/lib/message-converter.ts` and `ui/src/components/assistant-ui/thread/SystemMessage.tsx`. `ConnectionStatusCard`, `ExecApprovalNoticeCard` and `VaultApprovalNoticeCard` in `cards.tsx` provide concrete typed status/action precedents. The older `chat-synthetic-message-cards.md` marker protocol is not the pattern for new A2A cards.

System entries normally reach the model, so hiding a card or adding secret data to its metadata does not protect pairing codes. Store safe facts and a request ID, and use direct authenticated UI reads/submission for the short-lived code. `user_prompt` secret fields illustrate bypassing model context but persist into the vault, which is not the proposed pairing-code store. Passive facts use the typed append path; cross-session continuations use `deliverSystemSessionInput`. Active-run interrupts retain the active run's tools, so revocation/cancellation must be enforced in state rather than relying on a toolless system turn. Remote message bodies remain untrusted content and never become privileged system entries. Existing central provider adaptation may use a user-role carrier and a `[System message]` label; that compatibility path does not justify a new feature-specific marker protocol.

## First-class remote agents, project membership, profiles and files

The operator subsequently clarified that remote agents are a new agent type, must appear beside local agents everywhere with a remote badge, and must be assignable to projects. They must exchange files and periodically refresh published descriptions and avatars. This supersedes the earlier proposed separate saved-reference roster: use the canonical registration/directory with an explicit remote execution type, while keeping connection grants distinct. The prohibition on fabricating a local executable worker remains; it is not a prohibition on registering a real remote agent.

Investigation found an existing `AgentRuntimeSchema` discriminating `embedded` and `acp` in `runtime/src/config/zod-schema.agent-runtime.ts`, making an `a2a` execution type the candidate extension. Keep role (worker/coordinator etc.) separate from runtime location. Update strict allowed keys/canonicalization along with the schema, and use the shared `ui/src/monitors/agents.ts`, `AgentPicker`, project membership and agent rendering paths rather than a second remote-only gallery. Availability and action eligibility remain separate from presence in the roster.

The plan proposes that project membership does not by itself export project memory or workspace content; only explicit messages, attachments and job inputs cross the connection. This is a proposed default, not an operator ruling on remote project knowledge access. Remote peers must not join blanket trusted-local credential grants. Metadata refresh preserves local IDs and project/chat bindings and cannot expand access or silently accept a changed identity/origin. A2A Agent Cards carry descriptions and icons, and their discovery guidance supports periodic conditional refresh; cached avatar handling should reuse the existing runtime-serving path.

Bidirectional files use A2A content/artifacts and Player One's existing local attachment references, with scoped authenticated transfer, bounded streaming and controlled inbound storage. No shared filesystem or implicit folder synchronization. File transfer and profile refresh follow the working teammate slice and precede job integration that depends on artifact exchange.

The operator clarified ordinary direct chat: remote agents should appear and answer like regular agents throughout the site, and A2A conversion must live centrally in the gateway/runtime rather than be scattered through the UI. The plan now includes a single bidirectional runtime adapter: native chat/teammate input becomes A2A requests; received public messages, task states and artifacts become canonical local transcript records and existing gateway stream events. Direct human chat produces assistant replies; deliveries into another agent's chat preserve teammate attribution. The UI needs remote badges/capability-aware controls, not a second protocol/parser. Conversion is partial: absent reasoning/tool/usage facts are not invented, partial chunks do not become agent-waking turns, and runtime lifecycle facts use typed system entries. Both direct chat and teammate round trips are in the first usable milestone.

The operator explicitly requires the official A2A SDK, not a reimplementation. The SDK owns wire schemas, protocol client/server behavior, serialization and stream parsing; Player One owns the integration with its pairing, grants, persistence, routing, file access and native chat projection. Inspect and use the SDK's capabilities before adding wrappers or substitutes. Selecting and pinning a compatible SDK/protocol version remains implementation work.

## Scope simplification and capability audit

The operator requested simplifying the development plan, asked whether existing features beyond replies/files were missing, then clarified both that extras must be supported by A2A and that replies/files are enough if they are not. The final baseline is ordinary remote conversations and bidirectional files, not full Player One UI/control parity. The plan was rewritten into three delivery stages: working conversation, everyday use, then automation. Mandatory human pairing, first-class remote registration, shared roster/project support, profile refresh, agent-led management, cards/revocation and eventual spawn/jobs remain in scope.

The audit used the chat dossier, current UI skill, sessions and voice documentation plus the official A2A specification and JavaScript SDK. Naturally supported additions are follow-up messages/input-required tasks, structured results, media parts/artifacts, task status, streaming, cancellation, task retrieval/subscriptions and optional webhook monitoring. A2A media formats do not imply live calls. Rich user_prompt forms, remote model controls, exact fork/rewind/compaction and screen/browser control have no ordinary standard mapping established here and must not drive bespoke extensions. Privileged approvals stay with the owning instance; an auth-required state is not a grant to resolve them.

The local transcript still supports ordinary local chat organization/history. A2A does not guarantee replay of every transient status/message after a disconnect, so recover available task state/artifacts and do not claim lossless replay from protocol support alone. Preserve public structured results without treating remote data as executable UI or trusted system entries. Use SDK behavior and peer capability discovery rather than reimplementing protocol checks.

The simplified plan replaces the accumulating architectural essay. This inbox preserves the chronological decisions and investigation findings, including earlier proposals later superseded. No runtime/UI implementation was started.

## Long-running conversation ownership

The operator clarified that these are ordinary long-running chats, not one-off calls. The instances themselves maintain history; all replies, questions and follow-ups must land in the same chat where the exchange began on each side. Use a durable connection-scoped association between local chat, peer conversation and A2A context. A2A tasks are units of work inside that conversation, not a reason to create another chat. Stream closure, task completion or an instance restart must preserve the association. Each side keeps its own transcript/private context; only public exchange crosses the boundary, and private history need not be resent with every message. Distinct chats with the same agent must remain distinct, and late output must not silently revive deleted conversations.

## Isolated development start, 2026-09-17

The operator asked whether pathspecs or another mechanism could isolate branch work from other agents and authorized beginning a small slice. Pathspecs scope Git paths; a separate worktree isolates branch, files and index. Used the existing lane helper to create branch `lane/a2a-sharing` in a sibling lane worktree, leaving the shared checkout on `main`. Copied the plan and decision record into that lane. The helper links runtime dependencies to the shared checkout, so the SDK proof uses its own package directory and locally installed dependencies; no install ran against the linked runtime node_modules.

Added an internal plan with the official SDK pinned to 1.1.0 and Express 5.2.1, an npm lockfile and three Node tests against a deterministic real loopback HTTP server. Verified input-required question/answer continuation on the same task/context; a later task on the same context; separate context creation; a recreated client continuing an existing context and retrieving the prior task; and bidirectional binary transfer via streamed artifacts with retained task retrieval. Final run: 3/3 passed in under one second, under the shared test-runner lock; JavaScript syntax check also passed. No full runtime build/typecheck/test suite was needed for this separate JavaScript-only experiment.

The first fixture attempt incorrectly assumed generated `fromPartial` factories; SDK 1.1.0 exposes `fromJSON`/`toJSON`. Replaced the assumed factory with the SDK's actual JSON conversions. Binary deserialization yielded Uint8Array, so a Buffer-prototype assertion failed despite identical bytes; corrected the comparison to compare byte content using Buffer.from. Both issues are recorded in the proof README. These were fixture/API assumptions, not Player One test-runner failures.

This proves protocol feasibility only. No Player One runtime/UI code changed, no public service started, and no tenant/model calls ran. Anonymous fixture access is loopback-only and cannot validate human approval. Server restart, durable session mapping, native transcript conversion, reasoning/tool exclusion, pairing/auth/revocation and production attachment handling remain implementation work. Recommended next slice: durable connection/context-to-chat mapping and human-approved connection lifecycle, then one direct/teammate exchange through the SDK adapter.

## Curation follow-up

No current concept or dev-skill was changed. Obvious related nodes are an internal note, `engram/concepts/projects/session-input-delivery.md`, `engram/concepts/decisions/agent-registration-authority.md`, `docs/technical/subsystems/channels.md`, `docs/technical/runtime/auth.md`, and the new implementation plan. This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
