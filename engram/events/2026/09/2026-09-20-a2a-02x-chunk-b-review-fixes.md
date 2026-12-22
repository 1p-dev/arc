> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 02 chunk B: the independent review's findings, closed

Lane `{02x}` of the 2026-09-20 A2A agent-sharing round, on `lane/a2a-02x`. Source of the findings: the read-only review `{02br}` ran against the flipped world (`.local/orchestration/2026-09-20-a2a-sharing/lanes/02br-review-chunk-b.md`). Ten of its eleven findings are closed here; F5 is section 02 chunk C's.

The shape of the whole thing is worth keeping on its own: **the authorisation path held, and every defect was in the gap between what the suite asserted and what the code did.** The batch was 73 files and 680 tests green when the review was written. F1 needed more than three exchanges to show, F2 needed two source addresses in one test, F3 needed a session that already carried the stamp, F4 needed a caller nobody had written yet, F6 needed fifty context ids, F9 needed a second writer into a hosted chat. That is the same shape as the two blockers the paired end-to-end proof found the day before.

## Owner authority: a remote peer is never the owner, and the rule is flat

`resolveSessionOwnerAuthority` (`runtime/src/agents/session-owner-authority.ts`) suppressed its sticky session-stamp arm only for a DECLARED `external_user`. `remote_peer` is deliberately a fourth provenance kind and not a reuse of that one (`sessions/input-provenance.ts` says why: the external-user activity index and the auto-titler both read `external_user` as "a human typed this into the dashboard"). So a peer's turn into a session carrying `ownerAuthority: true` resolved `{ isOwner: true, source: "session-stamp" }` and the run was registered with the owner-only tools.

Three docstrings stated the safety property backwards, in the modules that own the boundary -- `sessions/remote-author.ts`, `agents/session-input/service.ts` and `a2a/conversation/local-actor.ts` -- all crediting `senderIsExternalUser` for a guarantee that condition was what broke. **A false safety claim repeated in three modules is worse than no claim, because it is what the next reviewer reads instead of the code.** All three now name the resolver.

The rule as written: a turn whose declared provenance is `remote_peer` is not the owner through EITHER arm, and never mints the stamp. Flat, not just the session arm, because the durable session-input dispatch that carries a peer's turn is a forced synthetic client that can hold a trusted run authority of its own -- and that authority is the connection arm's third fact.

**What made it reachable.** `chat.send` refuses a local person typing into a chat a peer opened (`no_return_channel`). The `agent` method, which is where channels, flows, cron, webhooks and the CLI's `agent-via-gateway` all arrive, had no hosted-conversation guard at all: `resolveAgentIdFromSessionKey("agent:general:a2a:<digest>")` answers `general`, which is local, so the imported-agent refusal loop did not fire. One admin-scoped turn stamped that session for good. The guard now allows exactly two things into a hosted chat -- the peer's own message (`remote_peer`), and the platform's re-entry into a turn that agent started (an `inputSystemEntry` with the internal permission the queue's forced client grants) -- and refuses everything else with the token `chat.send` already uses.

## The remote author was guarded one call site away from the thing it guards

`agent.ts` refuses a `remoteAuthor` from any connection without `allowRemoteAuthorAttribution`, and `server-plugins.ts` grants that permission for ANY durable session-input row. So the real boundary was never the method: it was whoever got to write the row, and `createGatewayBoundSessionInputRuntime.deliver` wrote whatever provenance it was handed. Any in-process caller could have had text rendered to the model as a named person on a connected instance, and to the UI under that person's name, with no authenticated peer behind it.

Closed at the queue, in the shape that file already uses for a privileged fact (`deliverWithRunAuthority`): **the privileged fact is the DOOR, not a field.** The plugin runtime's `deliver` refuses a `remote_peer` kind or a `remoteAuthor` on any kind; `deliverA2aPeerSessionInput` is bound to the same queue in the same factory call and is absent from `PluginRuntime["sessionInput"]`. The A2A ingress is its one caller.

Ambient request scope was considered and rejected as the discriminator: a plugin calling outside a gateway request looks exactly like core.

Side effect worth knowing: `a2a/conversation/ingress.ts` no longer imports `plugins/runtime/index.js` at all.

## The hop bound was measuring conversation length, and a hosted conversation died at it

Two mechanisms, both wrong in the same direction.

`recordA2aContextChain` only ever moved forward and never read `chain_id`. The two resets are both driven by a LOCAL human, and the hosting side has no local human in its path, so its count could only climb -- and the fresh chain the importer's person mints on every message (reset, then advance: a new uuid at hop 1) could not lower it. And `reply-stream.ts` spent a hop per projected reply ROW, so an ordinary turn writing five assistant rows cost five. After the bound's worth of rows every reply in that conversation was refused `hop_limit_exceeded` for ever, about a loop that had not happened, while the importer's person kept typing and kept being answered into a chat whose answers no longer crossed.

Fixed by adopting a chain whose id differs from the stored one (only-ever-forward stays the rule WITHIN one id, which is what refuses a replay), and by taking one hop per TURN, lazily on the first projected row. One hop per turn is what a hop means locally: `nextWakeChain` in `agents/team-chat/runtime.ts` takes exactly one per waking send, whether the answer was one paragraph or five.

**And the trust model is now stated rather than implied** (`conversation/hop-guard.ts`): the inbound bound reads the SENDER's envelope, an absent chain is hop 1, and a peer that rotates chain ids starts again. That is inherent to a causal chain across an untrusted boundary. The loop guard is for cooperating instances; what bounds an uncooperative peer is the per-grant budget.

## Rate limiting keyed on the proxy, and an authorised caller cleared a stranger's counter

Both A2A routes keyed `gateway/auth-rate-limit.ts` on `req.socket.remoteAddress` with no forwarded headers and no trusted-proxy list, and both of the operator's instances run behind Traefik. Ten deliberately bad requests from anywhere put the shared bucket into a sixty-second lockout and every authorised peer's message was refused 429 before its signature was looked at -- unauthenticated, at ten requests a minute. The protocol route then reset that shared bucket on every successful authorization, so a legitimate peer's traffic continuously wiped an attacker's counter.

`a2a/http/client-address.ts` is now the one owner for both routes, and it asks the platform's own resolver: `gateway/net.ts`'s `resolveClientIp` walks `x-forwarded-for` right to left for the first hop that is not a trusted proxy, matches `gateway.trustedProxies` by CIDR, and fails closed. `gateway/server-http.ts` already keys its own limiter on exactly that.

**A deliberate deviation from the brief, recorded because it is a judgement call.** The brief said to extend `infra/net/forwarded-request-url.ts`. That module reconstructs a URL and carries only an exact-match proxy list; a client-address resolver there would have been a SECOND owner of a fact `gateway/net.ts` already owns, which is the thing the instruction exists to prevent.

The protocol route now has two keys: the vouched address before the grant is known, `peer:<peerId>` after it, and the success clears the peer's key alone. Remaining limit, stated: two callers sharing one vouched address still share a lockout. That is what address-keyed limiting is.

## An approved peer had no budget

A human approving a peer to talk to an agent is not approving it to spend the host's model budget, storage and file descriptors without bound. One peer could send N messages with N fresh context ids and get N chats, N session-input rows, N model turns and N SSE streams polling the transcript every 750 ms for ten minutes each.

`a2a/transport/grant-budget.ts` holds four numbers and where each came from: 64 open conversations, 4 concurrent streams, 6 new conversations a minute, 30 turns a minute. New wire token `grant_budget_exceeded`, its own rather than collapsed onto `unknown_context`, because a peer holding a grant learns nothing from it and can act on it by waiting.

**A trap worth keeping: `gateway/auth-rate-limit.ts` cannot be reused for a non-IP key.** Every key it takes goes through `normalizeRateLimitClientIp`, which resolves the key AS AN IP and answers the literal string `"unknown"` for anything else. Keying it on a grant uuid would have put every grant on the instance in one bucket -- the same defect as the finding above, one module over. This was written, type-checked and only caught by reading the limiter's own normaliser.

**And `res.writableEnded` does not mean the client went away.** Node sets it when THIS side calls `end()`. An SSE loop that breaks on it keeps polling after the client destroys the socket. The route listens for `close` now, and breaking out of the `for await` returns the generator, which runs its `finally` and releases the grant's streaming slot.

## The smaller ones

- `ensureImportedAgentSessionRecord` is the second named door for creating a chat record and its contract -- "its only caller is A2A's own conversation layer" -- was a docstring with nothing behind it. It carries the positive check its name implies now.
- The reply source refuses a mark that is no longer on the active branch, rather than falling back to the newest sixty rows and projecting assistant rows from BEFORE the mark.
- `docs/conversations.md` states what the projection promises: an allowlist over RECORD KINDS, never over content. An agent that chooses to restate private context gets it projected and redacted, not withheld.
- The reply source answers a chat tail, which equals "this task's reply" only while a hosted chat has one writer. **A transcript row carries no run identity** -- `openclawTurn` is stamped on an external user's message and nothing is stamped on an assistant row -- so there is no fact available that could tie a row to the task waiting for it. The guarantee is held at the door instead.
- A roster row no longer says reachable in a process with no transport bound. `getA2aTransport()` returns a module variable, so the old reason for leaving it out ("a roster row is read far more often than a turn is sent") bought nothing.

## Test traps this lane paid for

- `openBoth()` in `src/a2a/store/conversations.test.ts` opens `grant-a/ctx-1` and `grant-b/ctx-1` -- the same peer context id under two grants, which is the point of that fixture. A case that invents `ctx-2` advances a row that does not exist and gets `{ ok: false, hop: 1, limit: 1 }` rather than the bound, which reads exactly like the bound firing.
- The `agent` method validates its params before anything else runs, so a case that omits `idempotencyKey` or sends an empty `message` refuses on the schema and proves nothing.
- **A fabricated context row makes a stream look like one that never opened.** A route test that returns a hand-made `A2aContext` from `admitContext` leaves the task row pointing at a conversation that does not exist; the stream then dies inside the generator with the SSE headers already sent, so the response is 200, the first frame is an error, and a test watching a counter sees nothing. Use `openA2aContext`. `reply-stream.round-trip.test.ts` records the same trap for the chain advance.
- A refusal decided INSIDE a streaming generator reaches the peer as whatever the route writes on its catch. It wrote a fixed `stream_failed`, so every deliberate refusal on a stream was indistinguishable from a crash. It carries the error's `metadata.playerOneReason` now, which is the same token the non-streaming channel returns.
- `createSessionRecordInLane` needs a chat catalogue row first (`recordExternalUserActivity`), or the binding fails with "chat catalogue row disappeared before binding". Same order `voice/telephony/chat.ts` uses for a stranger's phone call.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
