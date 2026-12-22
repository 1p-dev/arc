> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 02 chunk A: the review fixes, and what they taught

Lane `{02f}` in the 2026-09-20 A2A agent-sharing round, on `lane/a2a-sharing`. Source: the independent review of `{02}`'s chunk A (`.local/orchestration/2026-09-20-a2a-sharing/lanes/02ar-review-chunk-a.md`). Four defects, eleven hardening items, then three additions the coordinator routed after the transport lane landed.

## The defect that mattered, and why nothing saw it

Every accepted remote-peer message THREW inside the durable session-input queue. `a2a/conversation/ingress.ts` asked for `steerMode: "interrupt"`, and `isInterruptEligibleInput` in `agents/session-input/service.ts` admitted only `system` inputs and `inter_session` provenance. The single path chunk A exists for was dead from the day it was written.

The suite could not see it because the ingress tests supplied their own `deliverSessionInput`. **A seam's suite needs at least one test through the REAL collaborator.** That is now a house rule in this round, and `src/a2a/conversation/ingress-queue.test.ts` is the shape: the gateway's own delivery service over a real queue store, with only `loadSessionEntry` and `steerIntoActiveRun` doubled, so the eligibility rule, the enqueue, the interrupt worker and the steer-or-queue decision are all the product's.

## The design call worth remembering: a remote author is not a team-chat record

Fixing eligibility alone would have shipped an impersonation: `session-input/gateway.ts` mapped anything that was not `inter_session` to steer source `"user"`, which `agents/steering.ts` renders as "the user sent this while you were working", and the idle path added no attribution at all. `docs/access.md` forbids remote identity metadata impersonating a local operator.

The obvious carrier was `TeamChatRecord`, which `{02}` had already extended with `remoteAuthor`. **It does not work on the hosting side.** `TeamChatRecord` requires `fromAgentId` and `fromSessionKey`, and both are LOCAL canonical ids; a peer addressing an agent this instance published has no local agent id at all. Filling those fields means inventing a local identity for a remote principal, which is the impersonation itself, and every consumer of `fromAgentId` (the teammate reply-route guidance, the model marker, the UI's teammate card) would then act on it. Making the two fields optional was the other option and ripples through every reader of a widely-used type.

The author rides `InputProvenance` instead. That vocabulary already answers "where did this turn come from", is already persisted on the user message, already reaches the UI converter, and already reaches the provider boundary on every later request -- so one optional field attributes a peer's words live, on replay and in the chat, with no second carrier to keep in step. `sessions/remote-author.ts` owns the type, the normaliser, the model marker and the regex that recognises a marker somebody else wrote.

Two consequences worth knowing:

- The idle path needed no new pass. `annotateIncomingTeamChatMessagesForModel` already walks every user message of every provider request, and it now reads a peer's author the way it reads a teammate's record.
- `run/team-chat-run-input.ts` had to stamp pi's own copy of the run input with the provenance, for the same reason it stamps the team-chat record. Without it the FIRST provider request of the delivering turn goes out unattributed and only the replay is marked -- **finding F8 exactly, one carrier along.** Any new per-turn fact the model must see has this gap by default.
- `remoteAuthor` is deliberately absent from `gateway/protocol/schema/primitives.ts`'s `InputProvenanceSchema`, which is `additionalProperties: false`, so no wire caller can mint an author.

## One error class, three causes, one destructive reading

`SessionInputTargetNotFoundError` is raised for no session record, an agent that is not registered or not authorised, and an Engram admission that was not restored. The ingress recorded all three as a permanently deleted chat. The cause travels as a token on the error now (`reason: "session_missing" | "agent_unavailable" | "admission_unavailable"`), because gating on the message text would be gating on English. Only `session_missing` is terminal.

**The hosting side's first message hit this every time.** A published agent's chat does not exist until somebody talks to it, so the queue refused the target and the ingress read that refusal as deletion. The chat is created at ADMISSION now (`a2a/conversation/local-chat.ts` and `admission.ts`), through the two steps a stranger's telephone call already takes (`voice/telephony/chat.ts`): `recordExternalUserActivity` for the catalogue row an external sender needs, then `ensureSessionInputTarget`, which requires that row, proves the catalogue identity and rolls its own write back if the binding fails.

**`ensureSessionInputTarget` is the right path, not the plugin runtime's `ensureTarget`.** The admin gate sits on the runtime BINDING (`gateway/session-input-runtime.ts`) and exists to stop a plugin caller minting chats on an operator's behalf. Core admitting a conversation an approved grant already authorises holds no operator client and is not what that gate is about.

The chat is derived from the conversation key, not random: both the chat and the conversation row are idempotent on their own, but only a DERIVED key makes them idempotent TOGETHER -- a first message retried after the row write failed would otherwise mint a second chat.

## Smaller rules that came out of it

- **A revocation's sweep belongs in the store primitive.** `markA2aContextsRevoked` had no production caller while its own docstring claimed one. It is called from `revokeA2aGrant` itself now: both revocation paths already pass through it, so the fact has one owner, no caller has a line to remember, and a third caller written later inherits it.
- **An unsequenced task update is ordered by nothing**, so a poll's answer and a replayed old event look identical. It may not move a task out of a TERMINAL state; to a task still waiting on somebody it is the newest thing anyone knows. The earlier `COALESCE` fix protected the high-water mark and left the state it was protecting open.
- **A task belongs to the conversation that first claimed it.** The key is `<grantId>:<peerTaskId>`, and a peer reusing one task id across two of its own conversations had the second's updates land on the first's row -- under an export grant, one customer's work reported into another's chat.
- **A peer's label is refused, not repaired.** Too long, or carrying a control character or a bidirectional override, means it is not this person's name; stripping characters renders a name nobody has under an attribution claiming to be exact. The caller already degrades to an honest remote agent.
- **Two peer-chosen segments joined on a colon make one key for two pairs.** Not across a grant (the grant id is ours and has no colon), but a peer colliding with itself, where the second message is deduplicated away as a retry of the first.
- **An observer type that says `void` does not stop anyone writing `async`.** A rejected handler was an unhandled rejection with nothing naming it. `void | Promise<void>` makes the shape the code must handle the shape callers may write.
- **A causal chain needs a durable home.** The inbound bound was enforced while every outbound message restarted at hop 1, which bounds nothing. It is two columns on the conversation row, because a turn begun before a restart answers after it.

## Two traps for any lane on a shared tree

- **A control test that passes is the alarm.** The gateway `agent` RPC tests omitted the method's required `idempotencyKey`, so every case refused on the schema before reaching the branch under test and passed while proving nothing. The local control -- an ordinary agent must still reach `agentCommand` -- is what caught it.
- **A pathspec commit scopes files, not hunks, and it fired here.** `{01}`'s commit `84b8cbba9` swept this lane's uncommitted `1p.db` chain columns (`schema.ts`, `schema.test.ts`, `store/rows.ts`, `store/types.ts`) into their publication-project commit, because those files carried both lanes' work at once. The code is correct and on the branch; only the attribution moved. Nothing was reset, because rewriting a sibling's commit on a shared branch is worse than the record being wrong.

## Where the code is

`runtime/src/a2a/conversation/` (`ingress.ts`, `local-chat.ts`, `admission.ts`, `authorship.ts`, `correlation.ts`, `native-state.ts`), `runtime/src/a2a/store/` (`contexts.ts`, `tasks.ts`, `grants.ts`), `runtime/src/a2a/wire/envelope.ts`, `runtime/src/a2a/transport/types.ts`, `runtime/src/sessions/remote-author.ts`, `runtime/src/sessions/input-provenance.ts`, `runtime/src/agents/steering.ts`, `runtime/src/agents/session-input/` (`service.ts`, `gateway.ts`, `types.ts`), `runtime/src/agents/pi-embedded-runner/team-chat-model-context.ts` and `run/team-chat-run-input.ts`, `runtime/src/agents/team-chat/target.ts`, `runtime/src/gateway/server-methods/agent.ts`.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
