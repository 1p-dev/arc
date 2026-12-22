> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A: the SDK transport, the protocol route and what the agent card may say

Lane `{02t}`, section 02 chunk B, round `.local/orchestration/2026-09-20-a2a-sharing/`. Branch `lane/a2a-sharing`, not deployed.

## What landed

The transport half of A2A agent sharing: a client over `@a2a-js/sdk` 1.1.0 implementing the runtime's own `A2aTransport`, a protocol route at `POST /__a2a__/agent/<id>` with its whole denial path, and the agent card at the same URL on `GET`. Files: `runtime/src/a2a/transport/**` (except the frozen `types.ts`), `runtime/src/a2a/http/{protocol-route,request-body}.ts`, eleven lines in `runtime/src/gateway/player-one-http/routes.ts`.

## The decisions worth keeping

**The SDK's `DefaultRequestHandler` is not usable for Player One's inbound model, and the route does not use it.** It is built around an `AgentExecutor` that runs inside the request and publishes on an event bus, backed by a `TaskStore` that keeps whole `Task` objects with their history. Player One delivers an accepted peer message to the durable session-input queue and the agent's answer arrives later through a different path; `a2a_tasks` holds a state and a sequence mark and deliberately no transcript, so it cannot honestly implement a `TaskStore`. `JsonRpcTransportHandler` takes ANY `A2ARequestHandler`, so the SDK keeps the JSON-RPC framing, the parameter parsing, the serialisation and the error mapping, and `transport/server-handler.ts` is the handler. There is no `TaskStore` implementation anywhere in the feature, which is the strongest form of "never the SDK's in-memory one".

**The agent card at a share URL is a PROTOCOL card, not a profile, and that is a security decision.** `GET /__a2a__/agent/<id>` is one request per guess. Section 01 had already closed exactly this oracle on the pairing route -- an unpublished id there answers with the same status, the same four fields and the same shape as a published one, with nothing recorded behind it -- and a card carrying a name, a description or a skill list for a real publication would hand all of it back through a different door. So the card carries: the id the CALLER asked for (echoed), one fixed sentence, the interface URL, `JSONRPC`, protocol version `1.0`, `streaming: true`, `pushNotifications: false`, the versioned extension `https://1p.dev/a2a/ext/conversation/v1`, empty skills, and a PROTOCOL SURFACE version (`1.1.0`) rather than the build's. The card handler makes no store read at all, which also removes the timing tell. The display name is not missing: a peer learns it from 01's pairing status reply once a person has approved, which is its one owner.

**A JSON-RPC refusal travels inside a 200, and an HTTP-status classifier reads that as uncertain.** Found by reading the client back before any test ran. The client now asks `error instanceof A2AError` BEFORE classifying by status, so a peer that deliberately said no is `peer_refused` rather than a send the caller reconciles against for ever.

**The rule for a lost response, and why the default is `uncertain`.** A send whose fate is unknown is `uncertain` (the caller reconciles against the peer's task state); only a failure code that PROVES the request never left -- `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_CONNECT_TIMEOUT` and the TLS handshake failures -- is `peer_unreachable`, which a caller may resend. A code this build has never met falls to `uncertain`, because the two mistakes do not cost the same: calling an accepted message unreachable duplicates somebody's turn on another machine. A 4xx is a refusal; a 5xx is `uncertain`, because a gateway in front of an instance that accepted the message answers 502 exactly as readily as a broken handler does. `runtime/src/a2a/transport/failure.ts`.

**The envelope is required on a message, not degraded.** Attribution degrades (`resolveA2aWireAuthor`), but the same envelope carries the causal chain, which is a BOUND -- and the hop guard's own docstring says a build that cannot read the envelope must not read a bound out of it, because a half-understood hop count reads as "plenty left". A grant only exists between two Player One instances today, so requiring the envelope costs nothing real and closes bound-stripping. Named limitation: the day a general A2A client can hold a grant, this is the line to revisit.

**`infra/http-body.ts`'s `readRequestBodyWithLimit` cannot be used on a route that must refuse a stranger legibly.** It calls `req.destroy()` on overflow, which tears down the socket the response is going out on -- the exact defect section 01 shipped and fixed on the pairing route (an empty status line and `SocketError: other side closed` instead of a 413). `runtime/src/a2a/http/request-body.ts` pauses the request instead, answers, and lets `res.end()` close the connection with the reply on it. The shared reader stays right for a route whose caller is a local service.

**Two core HTTP routes under one prefix, and the ordering that makes it deterministic.** `registerCoreHttpRoute` keys on the path and ignores a repeat, so one registration cannot serve both the pairing endpoints and the protocol path. `findMatchingPluginHttpRoutes` sorts prefix matches by DESCENDING path length, so a longer prefix (`/__a2a__/agent`) is tried before a shorter one (`/__a2a__`).

**A type-level guard that makes a sibling lane's new refusal token impossible to ignore.** `transport/refusals.ts` maps every member of `A2aExchangeRefusal` through `satisfies Record<A2aExchangeRefusal, string>`, so a token another lane adds to that union fails `pnpm tsgo` here until somebody decides what a peer should be told. It fired for real mid-session when the ingress lane added `message_too_large`.

## What the frozen `A2aTransport` interface could not express

Reported rather than worked around; the interface was not edited.

1. `A2aOutboundMessage` carries no causal chain, so the transport cannot carry the hop count an exchange inherited. The inbound bound is enforced at the route; the outbound chain comes from an injected `resolveOutboundChain` that defaults to none. Minimal fix: `chain?: A2aWireChain` on `A2aOutboundMessage`.
2. `A2aOutboundMessage.text` is a string, so `projectForPeer` cannot be applied to an outbound client message -- `A2aProjectable` has no member for "a string a local actor chose to send", and the `transcript_message` arm would DROP a human's message. Defensible (the projection guards records that were not written for a peer), but the caller must not hand a raw transcript row to `send()`.
3. `A2aOutboundMessage` cannot carry a file part, so a binary artifact cannot be sent through the transport at all.
4. `A2aTaskSnapshot` has no artifacts field, so a retained task read cannot report a peer's artifacts.
5. `fetchTask` returns `A2aTaskSnapshot | null` with no failure arm, and `null` means "the peer has no such task" -- a fact a caller acts on by abandoning the task. A transport failure therefore THROWS rather than flattening into the one value that reads as an answer.
6. `A2aCancelResult` has no `uncertain` arm, so a cancel whose response was lost reports `refused: peer_unreachable` with the detail saying which it was.

## For whoever picks this up

The transport is bound by `bindA2aSdkTransport()` (`runtime/src/a2a/transport/bind.ts`), which is idempotent. `A2A_REMOTE_DISPATCH_AVAILABLE` is still `false` and is the native lane's to flip in the same edit. A peer's FIRST message to a published agent needs an admitter passed to `configureA2aProtocolRoute`; without one an unknown context is refused, which is correct for the return path and means an inbound conversation cannot begin.

The trap to carry forward: **a peer's agreement about a context id is not continuity.** A peer restarted at the same address keeps its URL and loses every task; a known task id then fails cleanly, but continuing by context id silently SUCCEEDS on a new empty task. Player One's grant-scoped conversation row is what carries the conversation, and `runtime/test/a2a/interop-deterministic-peer.e2e.test.ts` measures exactly that difference against the SDK's own server.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
