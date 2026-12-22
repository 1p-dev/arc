> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A refused HEAD carries no token, and it cost the receiver every 403 it needed

Date: 2026-09-21. Lane `{03c}`, section 03 chunk B's real-collaborator battery.

## What happened

`runtime/src/a2a/files/download.ts` confirms an offered file's length and digest with a `HEAD` before it commits storage, and reads a refusal's reason out of the route's one-key JSON body (`{"error":"<token>"}`). The first real transfer the downloader ever ran showed the reason arriving as `content_missing` for a share that belonged to another peer.

**HTTP is what says so.** A HEAD response has no body. The route writes the refusal body exactly as it does for a GET, `refuseA2aRequest` in `runtime/src/a2a/transport/refusals.ts`, and Node suppresses it because the request was a HEAD. So `routeRefusalToken()` read nothing and `refusalFromResponse()` fell through to its status classification, whose default is `content_missing`.

**Why it mattered more than a wrong word.** Seven refusals share status 403 on the content route: `unknown_publication`, `no_grant`, `grant_pending`, `grant_revoked` (the connection), and `unknown_content_grant`, `content_grant_expired`, `content_grant_revoked` (the share). All are terminal, so the downloader's BEHAVIOUR was right; what was lost was the difference between "your connection was ended" and "that share was ended", which is the only part a person can act on. an internal plan requires the relevant reason to reach BOTH chats, and chunk C puts this token on the wire in the receipt notice, so a wrong word would have travelled to the other instance.

## The fix, and the better one

In the downloader: when the length check is refused, ask once more as a `GET` with `Range: bytes=0-0`, the smallest request whose refusal body is legible, and classify from that. It costs a request only on a transfer that has already failed. A probe that succeeds is reported as retryable rather than as the terminal cause the status suggested, because the share is demonstrably usable.

The better fix belongs to whoever owns `transport/refusals.ts`: a machine-readable token in a response HEADER beside the body would make every refusal legible to a HEAD and cost nothing. It is a wire-contract change across the protocol, pairing and content routes, so it is a coordinator decision rather than one lane's. Recorded in an internal plan.

## Two traps for whoever writes the next A2A fixture

- **A revoked grant cannot be put back.** `activateA2aGrant` only moves a PENDING grant to active, deliberately. A test that revokes a shared grant in a `try` and "restores" it in a `finally` silently does nothing and takes every case after it with it. Mint a grant for the case that ends one.
- **One grant per (direction, grantee, publication).** The store has a UNIQUE index, so a second outgoing grant to the same imported agent is refused. Two connections to one instance are two publications, which is what they are in production too.

## What the battery is, for the next reader

`runtime/src/a2a/files/download.transfer.test.ts` and `download.storage.test.ts` drive `downloadA2aSharedFile` against the production `/__files__` route over a real socket: the production RFC 9421 profile, the production nonce table and grant store, the production storage evaluator, and the workspace's own upload commit. Three things are arranged and each is named in the file headers: one database (so the downloader signs with the peer's key through the `loadIdentity` seam, because presenting this instance's own key is `self_peer` and correctly so); the CLOCK on three cases, through the guard's `fetchImpl` seam, which controls WHEN a body is cut, a source is rewritten or a stream dawdles and never WHAT; and the filesystem measurement on the storage cases, through `reserveStorage`'s own documented `statfs` seam, because a box with hundreds of gigabytes free and other lanes writing to it cannot otherwise be made to refuse.

## The durable fix, ruled and landed the same day

`{a80}` ruled the header in for ALL THREE A2A surfaces rather than leaving the receiver's probe as the answer. `A2A_REFUSAL_HEADER` (`x-player-one-a2a-refusal`) now carries exactly the token the refusal body carries and nothing more: the protocol and content routes get it through `refuseA2aRequest`, the pairing route through its own `refuse`. Every indistinguishability property already argued for the body holds unchanged, because the header says no more than the body did. The downloader prefers it and keeps the one-byte probe as the fallback for a peer on an older build.

The four A2A header names joined `canon/wire-headers.ts` at the same time, which closed a gate that had been red since chunk A landed: `pnpm lint:wire:header-names` was failing on main for `x-player-one-a2a-content-version`, `-content-sha256` and `-chunk-bytes`, spelled as literals outside the one table that owns wire header names.

## And the case a live pair found: a peer's redeploy page

During a redeploy a peer's reverse proxy briefly answers everything with the UI's index page under 200, the content route included. That was TERMINAL in two ways: the absent version header read as version 0 and refused `unsupported_content_version`, and a 200 answering a ranged GET refused `range_not_honoured`. Either ends the reference over a deploy and needs a new explicit share for a file that never changed.

`not_the_content_route` is the refusal for it and it is RETRYABLE. **Where the line falls is the part worth remembering, and a pin found it:** an answer carrying NONE of the transfer's headers did not come from a content route at all, which is weather; an answer carrying SOME of them IS a Player One route on a contract this build cannot check, and stays terminal. "None of ours", not "not all of ours". The first version of the rule said "not all", and `download-reference.test.ts`'s pin for a sha header with no version went red immediately.

## Current retrieval

- an internal note
