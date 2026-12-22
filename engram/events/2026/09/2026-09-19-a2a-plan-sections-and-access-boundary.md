> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A plan sections, zero local resource access and reciprocal imports

## Confirmed product decisions

The operator confirmed that imported remote agents get no access to local project/primary/global memory, workspaces, directories, tools or credentials. Project assignment is organization/routing only. A local operator or authorized local agent explicitly sends the message, self-contained job brief and selected attachments. File exchange requires grants for exact content versions, not directory access. Returned files become controlled local attachments; applying a patch or moving results into job files remains local work. There is no new trusted-remote mode.

Remote delegation is still useful for plans, research, generated files and patches. It must not export the existing local worker workspace/tool contract. Local job services retain claims and outcome authority; remote acceptance followed by a lost acknowledgement requires reconciliation rather than duplicate spawning. The task-spawn-worker source currently constructs workspace handles/basePaths and expects local lifecycle tools, so remote work needs its dedicated runtime branch/bridge.

Only the instance importing the published agent initiates a new external conversation. The publishing host can send later messages into the established mapped chat, including after a task ends, but cannot contact unrelated local agents, create unsolicited chats or recreate a deleted chat through a return message.

For reciprocal imports, each side separately requests access to a particular published agent and completes human approval. The instances may reuse their own identity keypairs; their directional grants, pairing requests/codes, imported IDs and conversation mappings stay separate. Bare context/task IDs or agent names are not global identities. Revoking one grant stops its message/return/download authority without revoking the independently approved opposite-direction grant. This is agreed design, not tested production functionality.

## Development documentation split

The operator requested a small main plan, coherent coding sections, selective context loading and an orchestrator document with intelligence/effort allocation. They then requested reuse of the existing orchestration dev-skill instead of duplicating process instructions.

an internal plan now routes seven sections: identity/pairing/registration; conversations/adapter; file transfer/storage; UI/profiles/discovery; spawn/jobs; channels/flows/schedules; and integrated validation. Five design references separately own product, architecture, access, conversations and files. The topic README indexes them. The original PLAN path remains valid; detailed content moved into the references rather than leaving a second monolithic copy.

an internal plan links the orchestration router, coordinator/worker halves and parallel-agent planning skill. It keeps only feature-specific effort allocation, ownership, dependencies and gates. Strongest/highest effort applies to authentication, local-access denial, durable execution/routing, content integrity/storage reservations and job claims; normal capable effort suffices for settled UI/profile/guidance work with stronger review at trust boundaries. The feature LOG is a durable milestone record, not a duplicate live round/lane control system. A standing coordinator assigns integration/documentation work to a worker rather than becoming an implementation lane.

## Evidence and limitations

This pass changes Markdown only in the existing isolated feature branch. Production sections remain not started; the earlier three-test isolated SDK proof is still the only implemented evidence. Documentation validation covers local links/anchors, LF, control characters and diff hygiene; no runtime tests/builds or live probes are appropriate for this pass. The skill-first-principles link resolves to `runtime/assets/skill-data/skill-first-principles/SKILL.md` in this checkout; the older plugin location does not exist here.

## Curation follow-up

No existing concept or dev-skill was changed. Related known nodes are `engram/concepts/projects/project-knowledge-and-context-access.md`, an internal note, `engram/concepts/decisions/agent-registration-authority.md`, and the prior A2A sharing decision/file-transfer/routing inbox records. This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
