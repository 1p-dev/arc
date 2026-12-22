> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A pairing: the key binding's review findings, fixed

Date: 2026-09-20. Lane `{01e}` of the a2a-agent-sharing round, on `lane/a2a-sharing`. Nothing deployed.

Source: the independent review of section 01 chunk D, `.local/orchestration/2026-09-20-a2a-sharing/lanes/01dr-review-key-binding.md`. Eleven findings, D1 to D11.

## The one that matters: a short authenticated string has to be compared at both ends

The pairing derived a ten-character code from a transcript carrying both instances' long-term key ids, which is ZRTP's SAS and Matrix's `m.sas.v1`, and it worked. What did not work was the flow around it in one direction.

`claimOutgoingPairingRequest` registered the import the moment an UNSIGNED status reply said `approved`, and the Connections page called it on a five-second beat while a code was on screen. So no person on the requester's side ever acted, and the code authenticated the requester's key TO THE OWNER and nothing at all to the requester.

The attack does not need a man in the middle. Anyone who owns the URL the person was handed answers `POST /__a2a__/pair/request` with its own long-term key and its own ephemeral, answers `POST /__a2a__/pair/status` with `{"state":"approved"}`, and the agent is in the roster inside five seconds, while the person is still reading the code out. No derivation closes it: in that attack the attacker IS the Diffie-Hellman counterpart and knows everything an honest owner would. RFC 6189 section 7 requires the string to be compared at BOTH ends; `m.sas.v1` will not proceed to the MACs until both users confirm.

**The fix, on the operator's ruling.** Reporting and acting became two calls. `a2a.pair.poll` asks the peer and imports nothing, and is what the page polls. `a2a.pair.claim` is the person saying the other person told them, on the same call, that the code was accepted, and it joined `a2a.pair.code` and `a2a.pair.approve` in `A2A_HUMAN_ONLY_RPC_METHODS` -- in the contract, in the dispatch gate, in the tool's action union pin, in the UI parity copy and in the refusal wording. An abandoned request expires and imports nothing.

The page's wording is the load-bearing part, not the button: *stay on the call; ask them whether a request from you arrived and whether this code went in; if they say there is no request waiting on their side, stop here and do not finish it -- you are not talking to their installation.*

Also: the status reply's `peerPublicKey` is now compared with the key the request reply carried. A different one is `peer_key_changed`, which is the unapproved-rotation rule `docs/access.md` requires to fail closed, applied at the one point a peer can change its mind mid-exchange.

## The derivation, changed inside wire version 2

Three deviations from the specs the module cites, all closed in one commit because they are one layout:

- **Neither ephemeral public key was in the HKDF `info`.** `m.sas.v1` puts both in; RFC 7748 section 6.1 advises a KDF over K, K_A and K_B. Ours had K alone, safe only while no two exchanges can share a K -- which rested entirely on OpenSSL refusing small-order points, a platform behaviour nobody had written down or tested. Both keys are in now, in requester-then-owner order, which is why the transcript has to carry a `role`: "mine then theirs" is the one order two sides cannot share.
- **`info` was `|`-joined with no length prefixes.** Unambiguous by accident -- both key ids are fixed-width SHA-256 hex, but the request id and agent id are whatever the peer sent. Agent `a` + request `b|c` and agent `a|b` + request `c` were one transcript. Every field now carries a 32-bit big-endian length, as RFC 6189 section 4.4.1.4 does.
- **A non-canonical point encoding gave the same shared secret under a different string**, because RFC 7748 masks bit 255 when decoding. Hashing what a peer sent put a value in the transcript the scalar multiplication never uses. The bytes are masked once and everything downstream reads those.

Beside them: the derivation refuses an all-zero shared secret itself rather than trusting OpenSSL (unreachable today, present so a platform that stopped throwing could not change the module's security in silence), and zeroes the shared secret and info buffer, which is RFC 6189's erasure MUST kept as far as a garbage-collected runtime allows.

**MEASURED, node v22.19.0:** all seven entries of libsodium's small-order blacklist throw `ERR_OSSL_FAILED_DURING_DERIVATION`, in the masked form and as given. The review said "eight canonical small-order points"; libsodium's canonical blacklist is seven, and a hand-written eighth value is not a small-order point (it produces an ordinary non-zero secret).

Version 2 is a wire nothing outside this repository has spoken, so the derivation changed inside it rather than minting a version 3 for a version nobody ran. `SAS_DERIVATION_LABEL` moved to `player-one-a2a-sas-v2` so two builds of the lane cannot silently disagree.

## The other defects

- **The agent id was not bound.** The publication row was built from the reply's `hostAgentId`, not from the link the person pasted, and the agent was in no hash. Measured: paste `.../agent/researcher`, reply says `admin-bot`, row lands as `{ hostAgentId: "admin-bot", cardUrl: ".../agent/researcher" }`. A dishonest owner needs no interception at all -- the codes still match, because nothing hashed mentioned the agent. Now: the reply must name the agent the link named, the row is built from the pasted id, and the id is in the transcript on both sides.
- **`expiresAtMs` was unchecked.** Absent made `Math.min(undefined, x)` NaN, which reached the insert and threw `NOT NULL constraint failed: a2a_pairing_requests.expires_at` out of the RPC -- the exact failure the sibling type checks had been added to close.
- **A dropped reveal wedged every retry for ten minutes.** The requester minted a fresh ephemeral each attempt and wrote its row only AFTER the reveal, so any failure in between left the owner holding the FIRST commitment and the requester holding nothing. Every retry then revealed a key the owner had never committed to: `bad_reveal` until the owner's TTL ran out. **The row now comes BEFORE the reveal**, carrying the contribution and salt and no code, and a second attempt at the same link resumes from it. A row with no code is invisible to the page and refused by the claim, because no person can have read out a code that was never derived.
- **The decoy was distinguishable by stability.** Shape, status and fields matched a real reply; behaviour did not. A real publication dedups, so the same signed body twice returns the same `requestId`, `expiresAtMs` and `ephemeralPublicKey`; the decoy minted fresh ones. Two probes per name, inside the ten-a-minute budget. A decoy is now remembered per (caller key, agent id) for the TTL it is imitating, in memory, capped at 512, LRU. The existing shape test could not see it because it probes two different names once each.
- **Both prune functions had zero production callers.** `pruneExpiredA2aPairingRequests` and `pruneUnapprovedA2aPeers` were called only from their own tests, and the pin that read "the row pruned" performed the prune itself. So nothing reclaimed: expiry is a read-time filter and every unauthenticated probe left a permanent `a2a_peers` row. Wired into `infra/db-maintenance/maintenance-pass.ts`, the hourly self-limiting pass the job orchestrator's 30s tick already drives -- **no second timer**. It has its own catch there because it writes a different file (`1p.db`, not `orchestration.db`) and its tables only exist once the A2A migration has run.

## The live defect the review did not have: the gate was refusing the person

The human-only gate keyed on `client.connect.client.mode` and refused `cli` and `backend`. **The browser declares `mode: "backend"`** (`ui/src/gateway/client.ts`, client id `player-one-control-ui`), so `a2a.pair.code` and `a2a.pair.approve` were refused to the real Connections page. The review read the gate and listed `ui` among the modes that walk past it, which assumes the browser sends `ui`; it did not. Nothing but opening the page would have said so.

It is an allow-list of `ui` and `webchat` now, an absent mode is refused rather than read as a person, and the control UI declares `ui`, which is what it is.

**The swept reader list, because changing what every control-UI connection declares is platform-wide:**

- `clientMode` IS a field of the signed device-auth payload (`gateway/device-auth.ts`), but verification rebuilds that payload from `connectParams.client.mode` -- the mode in the SAME frame -- and never from the stored device row (`gateway/server/ws-connection/handshake-auth-helpers.ts:118-140`). So it is self-consistent at any value and an already-paired browser is unaffected. This is also the answer for the framed Sidekick panel, which IS the control UI and pairs as its own operator device.
- The two `backend`-specific server paths -- `shouldSkipBackendSelfPairing` and `allowGatewayRuntimeSessionMutation` -- BOTH also require client id `gateway-client`, which the control UI has never had.
- `isChatUiClient` matches the control UI by ID, not by mode.
- Only visible effect: a browser paired from now on records `ui` on its device row.

In `ui/src` there are exactly two literals and they must move together, because one is signed and the other is sent. They are one constant now, pinned by `runtime/src/gateway/server-methods/a2a.person-mode-parity.test.ts`, which reads the UI source as text.

## The rest

- The one-owner guard for the local resource principal had no `agents/prompt`, no `agents/tools` beyond `agents/tools/policy`, no `agents/sandbox` and no `flowdown` -- and chunk C's migration table lists ten converted sites across exactly those four. All four scanned; `listImportedAgentIds(`, `listSandboxedAgents(` and `hasAgentExecutionKind(` joined the forbidden idioms, because each answers half the principal question and passed every rule. `agents/sandbox/` was excluded wholesale with a stated reason; the reason is now stated PER FILE, which is tighter.
- `unknown_project` on publish checked existence, not access, while management authority is granted to agents unconditionally. It uses `listProjectsForEntity("agent", id)` now, the check the rest of the runtime already uses, and an agent caller with no id is refused.
- `forwarded-request-url.ts`'s bare-IPv6 branch returned any unbracketed three-colon host verbatim, out of a function whose docstring says it prevents injection. `net.isIPv6` is the fix; the allowlist both callers pass is what had been saving it.

## Traps worth keeping

- **Build a per-hunk patch with `-U0`, not `-U3`.** Filtering a `-U3` diff let git merge a sibling's change three lines away into one of mine, and it was committed under my message. Nothing was lost, but it took a disclosure and a second commit to undo.
- Fold indexes `main`. Not one file of this round's A2A work is in it, so "search Fold first" answers for the surrounding mechanisms only, and the code under review has to be read.
- A test that calls the prune itself proves nothing about a running instance. Pin through the production caller.
- A decoy has to match a real answer's BEHAVIOUR over repeated calls, not only its shape on one.

## Current retrieval

- an internal note
