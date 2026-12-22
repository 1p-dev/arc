> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A chunk B re-review: keying a rate limiter on an identity, and five smaller closures

Lane `{02y}` of the 2026-09-20 A2A sharing round, on `lane/a2a-02y`, cut from main `1e2592e5b`. Source: the independent re-review `lanes/02xr-rereview-chunk-b-fixes.md` over `{02x}`'s fixes for the chunk B review.

## The defect worth remembering: a rate limiter that resolves every key as an address

`runtime/src/gateway/auth-rate-limit.ts` ran every key it was given through `normalizeRateLimitClientIp`, which is `resolveClientIp({ remoteAddr: key }) ?? "unknown"`. Any key that is not an IPv4 or IPv6 literal therefore became the literal string `"unknown"`, and every such caller shared ONE bucket.

This bit twice in one feature, in two different modules, from the same root:

1. `{02x}` reached for the limiter for the per-grant budget, found the trap by reading the normaliser, wrote it down in `a2a/transport/grant-budget.ts` and built a twenty-line sliding window instead.
2. The same lane, in the same pass, keyed the A2A protocol route's post-authorisation bucket on `peer:<uuid>` -- a string, through the same limiter -- and did not carry the lesson back one file. Every paired peer on the instance shared `a2a-protocol:unknown`: one peer's ten refusals locked out every other peer, and any peer's success cleared the lot. `proxy-unvouched` landed in the same bucket, so an unauthenticated caller pooled with every paired peer.

**The lesson is not "remember the trap".** A lesson written into a docstring next door is a lesson that will not be carried. The fix is at the owner: the limiter now takes a `RateLimitSubject`, which is `string | undefined` (an ADDRESS, canonicalized exactly as before, every existing caller unchanged) or `{ identity }` (a caller this instance authenticated and can name, used verbatim, never resolved as an address, never loopback exempt, keyed `scope:id:<identity>` so it cannot collide with an address).

A SHAPE and not a string prefix, deliberately: a prefix is a rule every caller has to remember, and the defect being replaced was a string that looked like a key and was read as an address.

**Where an identity may come from.** An identity a caller can choose is the inverse of the defect, so each call site is checked: the A2A peer subject is built only after `authorizeA2aRequest` succeeds, from a peer id `crypto.randomUUID()` minted locally at pairing and matched to the request by signature; the unvouched subject is a module constant. A sweep of every limiter call site in `runtime/src/` found no third non-address key: the pairing route, `gateway/auth.ts`, the hook-auth limiter in `server-http.ts` and the ws-connection handshake all pass addresses.

## The second blocker: a counter that was cleared before it could count

The same route reset the peer's bucket immediately after the authorization, which is BEFORE every refusal that charges it, so at most one failure was ever in it and the peer-side check could not refuse with ten attempts. The limiter was dead code even once its key worked. Two refusals also spent nothing: an unreadable body, and the key-grammar refusal F11 had just added, so an authenticated peer could send either at line rate for ever, each costing a 256 KiB read and an Ed25519 verification.

The rule that came out of it: **decide the one place a success is recorded, and make it the point where the request is ACCEPTED, not the point where the caller is recognised.** Getting a signature verified is not a success.

## Provenance on the wire is a claim, not a fact

The hosted-chat guard in `gateway/server-methods/agent.ts` admitted any turn that DECLARED `inputProvenance: { kind: "remote_peer" }`. That kind is on the wire schema with no privilege check of its own and `agent` is in the `operator.write` group, so one field let any write-scoped connection take a turn in a chat a peer opened. The privileged fact is the DOOR: `allowRemoteAuthorAttribution`, which only a validated durable session-input row carries. Same shape as F4 next door, and the general form is worth keeping: **when a guard reads a field the caller supplied, find the fact the platform itself minted and read that instead.**

## A refusal that became a lost answer

F9 made `mark_not_on_branch` a refusal at the read, which is right, and ALSO terminal in the watch, which traded a possible duplicate for a certain lost answer: the peer was told its task failed while the host's reply sat finished in the transcript, logged as `chat_deleted`, which it was not.

The condition is wider than the compaction or rewind it was written for. `readA2aConversationReplies` walks at most `REPLY_TAIL_ENTRY_LIMIT` (60) entries, so a turn that writes more than sixty rows between two 750 ms polls -- an ordinary fast tool loop -- puts the mark out of reach with nothing wrong at all.

The watch already owned the recovery and its own comment said so: the `sent` set exists to keep a row from going twice when the mark falls out of the bound. So the watch now drops the mark, re-reads the tail IN THE SAME POLL (the turn can settle in that iteration and the rows would go with it) and yields only unsent ids; it reports `resynced` on the settled output and the reply stream logs `evt=a2a_reply_mark_resynchronised`. A missing session stays terminal. The cost is at worst a row the same peer received on an earlier exchange in the same conversation, never another caller's, because the door keeps a hosted chat to one writer.

## Smaller, same shape

- `deliverA2aPeerSessionInput` was a named door asserting nothing about what it forwarded, which is what F8 had just been corrected for one module over. It now requires a `remote_peer` provenance naming a peer; an unattributed peer turn reaches the model and the chat as the local operator's own words.
- `admitA2aGrantTurn` -- the bound that protects the host's model spend -- was the one of four with no test, because the case that would have caught it sends nine messages against a bound of thirty.
- `sections/02-conversations.md` answered "are the blockers open" twice and differently: the original paragraph was never removed when the closed list was added.

## Traps for the next lane

- A mutation control that made a branch unreachable with `if (false)` fed an object into a string-only helper, and the route threw. A control has to restore the OLD BEHAVIOUR exactly, not merely disable the new one, or it reads as an error rather than a clean failure.
- The A2A route harness had ONE peer, so nothing keyed on "which peer is this" could be tested at all. It has `addPeer()` now. Any fixture with one of something cannot see a defect about two of them.
- `harness.post({ body: "not json" })` is still SIGNED, so it passes the signature and the grant and is refused at the peek: the cheapest way to make an authenticated peer spend a failure on the real route.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
