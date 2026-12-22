> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The first A2A round trip between two Player One instances, and what it cost to get one

Date: 2026-09-20. Lane `{02p}` (section 02 chunk B, the flip and the paired proof). Branch `lane/a2a-02p`.

## The design error the proof found before it found anything else

Section 02 was built in pieces and every piece was green: the durable mapping, the ingress through the real queue, the SDK transport, the protocol route with its 23-row denial table, the projection, the projected reply, the hop chain. Nothing had carried a message between two instances, and the first attempt could not, for a reason none of those pieces could see.

**The hosting side had no way to answer.** `transport/server-handler.ts`'s `sendMessageStream` said in its own comment that the agent's answer "does not come back down this socket" and returns "as its own authenticated message". That needs three things that did not exist: an address for the importer (`A2aPeer` has no URL, `a2a_peers` has no column, and the signed pairing request body carries none, so the owner never learns where the requester is), a grant direction that lets the export side act as client (`resolveA2aClientTarget` refuses anything that is not an outgoing grant), and a second authorisation arm on the importer (`authorizeA2aRequest` resolves a publication of OUR OWN and requires an incoming grant, so a return call is denied `unknown_publication`). Five of the eight acceptance scenarios could not exist, and the flip would have made the roster claim an imported agent was reachable for what was in fact a one-way megaphone.

**The operator ruling that resolved it distinguishes two mechanisms the transport had collapsed into one.**

An answer WITHIN a task comes back on the exchange that asked, the standard A2A way: the hosting side streams the host agent's public output on the SSE stream while it is open, the importer's client consumes it and hands each conversational message to the ingress, and the ownership rule decides what it is. This needs no return address, works for an importer behind NAT with no public URL, and keeps interop with a plain SDK client.

A PROACTIVE message after the exchange has ended (the hosting side's human speaking later) is a different mechanism with a different authorisation: the requester's return origin recorded at pairing time from the SIGNED request body, shown to the owner's person in the same approval that already discloses return messages, plus that second authorisation arm scoped to an existing conversation. Carrying the address in the wire envelope instead was rejected: it is an address no human vouched for, which is the inverse of `transport/target.ts`'s own rule that the address is the one a person pasted.

## There is no in-process observer of a run's reply, and the transcript is the right source

Looked for one properly before building anything, because the instruction was to hang the reply off an existing seam rather than invent a second observer. There is none:

- An agent's own reply does NOT publish `emitSessionTranscriptUpdate`. Only injected rows (`chat-transcript-inject.ts`), the delivery mirror (`config/sessions/transcript.ts`) and `commands/agent.ts` do. A listener would have missed every real reply.
- The gateway's live chat events (`gateway/server-chat.ts`) are broadcast to connection ids. That is a UI transport, which is how the ACP bridge consumes them -- as a websocket client, from outside.
- The teammate path is not an observation at all: since 2026-07-24 a teammate's reply is an explicit tool call by the answering agent.
- A run's own `delivery` (`SessionInputRunDelivery`) is the channel framework, and an A2A conversation's return route is deliberately `{ deliver: false }`.

So the source is the TRANSCRIPT, read bounded through `readTranscriptTailBranch` from a mark taken before the peer's message is admitted, and projected through `projectForPeer`'s `transcript_message` arm, which had no caller and was written for exactly this. The decisive argument is not convenience: a reconnect reconciling from the transcript gives the SAME answer as the stream that was lost, where a live event would have given two answers to one question.

When the turn is over is runtime state -- `hasPendingSessionTurn(sessionKey)` -- never a guess about whether a reply looked final. Silence before a turn has ever been seen in flight is only the queue not having dispatched yet, which is what a start grace covers. A deadline ends the stream with NOTHING terminal, because saying `completed` to a peer because we stopped listening is the HTTP-write optimism `docs/conversations.md` forbids.

## A chat with an imported agent is a record, not a dispatch

The first message a person sent answered `session input target unknown agent id "peer-owner-general"`. `isAuthorizedSessionAgent` refuses every imported id centrally and is right to: no local session authority can start an agent that runs on another instance, and refusing in one place is what stops chat, teammate delivery, subagent spawn, session input and the rest each needing their own guard and each being the one that gets forgotten. But a person still HAS that chat, and creating its record -- a store entry, a transcript, a catalogue row -- starts nothing.

`ensureSessionInputTarget` is now the authority check plus `createSessionRecordInLane`, and `ensureImportedAgentSessionRecord` is a second named door onto the same creation for a chat whose agent runs elsewhere. A named function rather than a flag, because a boolean that turns a guard off is a boolean somebody passes by accident.

**Every unit test in the section was green while the feature was unreachable from the product's own first step.** That is what the paired proof is for.

## A field kept out of the wire schema, on a path that validates against it

The second defect the paired proof found, and the one that cost a whole run. Every peer message the hosting instance accepted was dead-lettered by the session-input queue after three attempts, with nothing in the transcript but three `session-input-failed` entries. The error was only ever in the receiving instance's own gateway log:

    session input dropped after 3 attempts: deliveryId=... sessionKey=agent:general:a2a:<digest>
    error=invalid agent params: at /inputProvenance: unexpected property 'remoteAuthor'

`a2a/conversation/ingress.ts` puts `remoteAuthor` on the input provenance, which is what stops a peer's words reaching the model as the local operator's. `InputProvenanceSchema` in `gateway/protocol/schema/primitives.ts` is `additionalProperties: false` and had no such field, deliberately -- the type's own docstring said it was "deliberately absent from the wire schema ... so no client can mint one".

**The intent was right and could not work, because the same schema validates the in-process dispatch.** A message for an IDLE agent starts a turn by re-entering the gateway's `agent` method: `deliverSessionInput` -> the queue's drain -> `runGatewaySubagentFromSessionInput` -> `dispatchGatewayMethod("agent", ...)` -> `validateAgentParams`. The steer path, for a target already running, hands the provenance straight to `steerIntoActiveRun` with no wire validation -- so only a message that had to WAKE an agent died, which is every first message of every conversation.

The fix is the shape the runtime already uses for a field a client may not send: the field joins the schema, and `server-methods/agent.ts` refuses it from any connection without the internal permission, exactly as `inputSystemEntry` is refused without `allowInternalSystemEntry`. The one grantor is a validated durable session-input row, because only a row the ingress wrote has an authenticated peer behind the name. A closed schema is not an authority mechanism when the runtime's own calls go through it.

**Why every unit test was green.** `ingress-queue.test.ts` drives the REAL queue and stubs the turn dispatch, so it recorded the provenance the ingress built and never put it through the thing that rejects it. The queue was real; the validator was not in the test. The pin now runs the provenance the ingress produces through the real `validateAgentParams` in `ingress.test.ts` -- single process, no boots, and it fails without the schema change.

**And the fixture lesson behind it, which is worth more than the defect.** A teardown deletes the temp home a few milliseconds after the assertion fails, and the delivery error with it: the queue records that it gave up, never what threw. The paired fixture now keeps both homes and prints their gateway log paths whenever a scenario fails or the setup throws. This particular error was read out of a RUNNING instance's log while the failing run was still in flight, which is not a method anyone should have to rely on.

## A recording proxy cannot sit in front of a pairing

Measured, with the control run both ways: with a recording proxy interposed (the owner told the proxy's URL is its public URL, so the share link names it and the peer signs for it), `a2a.pair.approve` answers `invalid_code`; with the proxy out of the path and nothing else changed, the same setup pairs. The SAS transcript binds the label, both long-term key ids, the agent id, the owner's request id, both ephemeral contributions and the salt -- no origin -- so this is not simply the authority binding catching a man in the middle, and which field the proxy disturbs is not yet established.

The rule taken from it: do not weaken anything to make the instrument work. The privacy claim is asserted where it is legitimate instead -- on the RECEIVING instance, which is where "what the peer actually received" genuinely lives: its hosted chat's transcript, built from the message that arrived, and its provider captures, which are what its model was handed.

## Fixture facts a paired suite needs

- **Two full boots cost about 113 s**, not the minutes the single-instance measurement suggested, and the 223 s skills-sync block did not bite once across several paired runs -- `waitForResponsiveInstance` handles it.
- **The hosted chat's key is a digest of the conversation**, so it cannot be known before the first message. Discover it from the hosting instance's own `sessions.list`; the opening message that creates it is therefore also the admission test.
- **Set the host's model on the SESSION, not the agent.** `agents.update` writes the config and the watcher answers with a restart, which is a full boot in the middle of a suite.
- **The harness has a `default` scenario key** (`candidates` in `agents/test-harness/server.ts` ends `..., context.sessionId, context.runId, "default"`), and with no scenario at all it ECHOES the user text. An echo is the stronger fixture for a round trip: the sentinel cannot appear in the importer's transcript unless the message crossed, reached a model on the other instance and came back, and no step-stealing by another agent can affect it.
- **Count host turns from the host's provider captures, not from a transcript.** "The reply was not reflected back as a prompt" is a claim about what did NOT happen, and only the provider's record of how many times it was asked can settle it.

## One worktree per implementation lane

Operator ruling the same day, after the shared source-booted tree cost a sibling three runs: each implementation lane gets its own worktree and branch, merging the integration branch IN and never out. A source-booted child inherits every other session's half-written file, and on this day that meant a red `sas.test.ts`, a `pnpm tsgo` error in a file this lane never touched, and a pairing failure that took two control runs to attribute.

Build filtered patches with `-U0`, not `-U3`: a sibling's `-U3` patch carried one of this lane's hunks into its own commit, because the hunk sat inside the context of a hunk it was keeping.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
