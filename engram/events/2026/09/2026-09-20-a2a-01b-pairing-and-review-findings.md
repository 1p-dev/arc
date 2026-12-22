> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 01 chunk B: the ten review findings, the reuse pass, and the owner's half of pairing

Round `.local/orchestration/2026-09-20-a2a-sharing/`, lane `{01}`, branch `lane/a2a-sharing`, commits `a694af5f0` through `c00aa0085`. Nothing deployed; no tenant or dev-host state touched. Chunk B is PARTIAL and the list of what is not built is at the end.

## What the independent review found, and what each fix actually was

Ten findings on chunk A, four blocking. The two that mattered most were both the same shape: a thing that LOOKED bound and was not.

**The signature covered less than it appeared to.** `@query` and `@scheme` were absent from the signed set, so a signature minted for `?task=1&role=reader` verified at `?task=2&role=admin`, and the same signature verified over plain HTTP. Worse, the verifier's `requiredFields` and `requiredParams` were load-bearing and untested: the reviewer set both to `[]` and the whole suite stayed green while a signature carrying no `created` and no `expires` verified, which is a signature that never goes stale. A peer chooses what it signs, so anything the profile does not REQUIRE is a part the other side can simply leave out. The fix is the two components plus a matrix that drops each covered field and each parameter in turn, with a full-set control above it.

**`@authority` bound nothing on its own.** It binds the authority the VERIFIER reconstructed, which proves the peer and the reconstruction agree, not that either is this instance. `authorizeA2aRequest` now takes a required `expectedOrigin` and refuses anything else before the crypto. Required rather than optional: an optional audience check is one nobody remembers to pass.

**A damaged identity file minted a new key.** Truncated, empty, wrong version and key-missing all produced a fresh instance key, and the write that could produce those files was `writeFileSync` onto the live path. Every peer's approval is bound to our key id, so a replacement silently revokes every relationship the instance has, and the operator's first symptom is every peer failing at once. Now: create only when the file is genuinely ABSENT, refuse on anything else, leave the file for recovery, and deny every A2A request with `identity_unavailable` at status 503 and a sentence a person can act on. Never mint, never take the runtime down.

**Three registration readers failed open.** The sandbox flag, the skill role and the imported-agent lookup each returned an EMPTY projection on a config they could not parse: no agent is jailed, no agent is remote, every agent is a worker. That is the permissive answer produced at exactly the moment the instance has least idea what is true, and a half-written config during a save is enough. They now share one cache that serves the last projection that DID parse. Note the direction: answering "yes" to every id would be the literal reading of fail-closed and would stop the whole instance, which is an outage, not a safety property.

**The clock window was not the two numbers it looked like.** `http-message-signatures` subtracts `tolerance` from `created` BEFORE comparing against `maxAge`, so 60 and 5 gave an effective window of `[now-55s, now+5s]` and a peer six seconds fast failed every request as a blanket signature error. 600 and 300 give a symmetric five minutes. Safe against replay only because the nonce is single-use and durable, so a wider window widens the period in which a captured request is REFUSED as a replay; the nonce retention is derived from the two constants so it cannot fall behind them. A stale denial now carries the measured offset in seconds.

**Nothing outside the two clamps read the execution kind.** The central refusal went into `isAuthorizedSessionAgent`, beside Engram and passthrough, which covers chat, teammate delivery, subagent spawn, ACP spawn, session input, tool invocation, the node-event surfaces and the agent command in one place. Three paths do not reach it and each needed its own: isolated cron calls the runners directly; the channel binding compiler produces a routing table that dispatch reads without asking any authority, so a binding naming a remote agent is dropped at compile; and `resolveDefaultAgentId` could pick an `a2a` entry marked default by hand, which would make somebody else's agent the instance's idea of itself in every path with no better answer.

**Seven more resolvers were keyed on an agent id and asked nothing.** Vault credentials first, because a grant naming an imported agent would be a grant a person could write and that would then work. Then the workspace directory resolver, the tool allowlist and the resolved tool policy (both answering an empty CEILING, never the null that callers read as unclamped), the skills role (null rather than "worker", so skills-sync does not build a local tree), the jail's own memory reader (the second memory ACL, which has to agree with the first or it is the way back into the primary the first one denies), the media roots, and the Fold status.

**A single instance could pair with itself.** Self-sharing means one owner's TWO instances, which are two instances with two identities. The product contract now says that in the same sentence that requires human pairing.

## The reuse pass, and the one thing that is genuinely new

The operator's ruling landed mid-chunk: reuse what the runtime has, centralise, keep files small. It changed the shape of the work, for the better.

- `store.ts` had reached 673 lines holding five facts whose whole design is that they are separate. Split into `store/{types,rows,peers,publications,grants,pairing-requests,nonces}.ts`, each with its own tests, as its own reviewable commit before any new code. Grants keep the imported registration beside them because a registration is an approval's local projection and has no life of its own.
- The attempt rule -- a miss costs one, the last one burns the record -- was inline in `device-code.ts`. Extracted to `infra/pairing-attempts.ts`; both flows use it. Device-code's existing suite is the guard on the extraction.
- The identity file read and write were duplicated between the device identity and the A2A one, and both carried the non-atomic write. Extracted to `infra/ed25519-identity-file.ts` with a temp-and-rename write and an ABSENT-versus-CORRUPT read. The corrupt-file POLICY stays per caller, deliberately: a device that cannot read its key has nothing bound to it but its own pairing and regenerating is fine; an instance key carries every peer's approval and must refuse.
- Approval authority is `roleScopesAllow`, the same function `device.pair.approve` reaches.
- The pairing cards are `appendSystemEntryInSessionLane` into the default agent's main chat, the `fold-unindexed` passive pattern.
- The signed fetch defaults to `resolveProxyFetchFromEnv`, so a peer call behind HTTPS_PROXY is not the one outbound request on the box that cannot leave.
- The Ed25519 SPKI prefix is imported rather than restated.

**The one new mechanism**, with the sentence the ruling asks for: a ten-character Crockford-base32 code (no I, L, O or U), grouped in fives, with the confusable characters folded away on the way in. Tried first: `infra/pairing-token.ts` (32 random bytes of base64url, for a URL) and the device-pair extension's `encodeSetupCode` (base64 JSON, for pasting into a field). Neither can be read aloud, and `docs/access.md` step 3 has the requesting person send the code "through their normal messaging or a phone call", where a mis-heard character has to fail as a wrong code and never as a different one.

## The authorization rule scope cannot express

A tool runs on its session's authority, and a session an operator drove carries operator scopes. So the scope check alone cannot separate a person from a model, and if it were the only gate an agent could approve its own pairing. `pairing/authz.ts` takes a caller KIND as well: management (list, inspect, publish, request, revoke) is open to an agent under local authority; reading a code and confirming one are refused to an agent whatever its scopes. Rejecting takes the confirmation authority too, because an agent that could reject could deny its operator every connection. A refused tool does not even cost the request an attempt, so it cannot burn one the operator is about to approve.

This is the same trap `dev-skills/system-entry-turns` records for system-entry turns, arriving from a different direction.

## Traps recorded

- **A module-scope call into a shared module puts a cycle in the graph.** `createAgentIdSetCache(...)` at module scope in three readers made `agent-entry-cache.ts` resolve its singleton during module evaluation, and the cycle surfaced as `Cannot access '__vite_ssr_import_4__' before initialization` with a suite collecting ZERO tests. It names a bundler symbol, not the cycle. The fix is to resolve lazily on first use.
- **A unit test of the channel binding compiler passes vacuously.** Consumers and channel plugins register at boot, so a unit run compiles nothing and "the imported agent is not in the result" is true of an empty result. The test registers a stub consumer, stubs the plugin, and asserts the LOCAL binding did compile as its control.
- **`dev-skills/system-entry-turns` line 20 was stale** and told the next lane to add a system-entry type in two files, naming a plugin mirror that retired with the plugin. Verified (no `plugin/` directory; the parity test now guards only catalogue hygiene) and corrected.
- The two environment facts from chunk A still hold: `pnpm install` in this worktree needs `--virtual-store-dir=<repo-root>/runtime/node_modules/.pnpm`, and `config:docs:check` is red on this branch independently of any change because the generator reads a stale shared `dist/`.

## Verification recipe

From `runtime/`, under `bash ../scripts/lock.sh run --for 12 test-runner "<what>" -- ...`:

    pnpm tsgo
    pnpm test -- src/a2a/request-auth.test.ts src/a2a/service.test.ts src/a2a/local-resource-denial.test.ts \
      src/a2a/local-execution-refusal.test.ts src/a2a/sdk-pin.test.ts src/a2a/pairing-code.test.ts \
      src/a2a/pairing/incoming.test.ts src/a2a/store/peers.test.ts src/a2a/store/publications.test.ts \
      src/a2a/store/grants.test.ts src/a2a/store/nonces.test.ts src/a2a/store/pairing-requests.test.ts \
      src/agents/policy/agent-entry-cache.test.ts src/canon/agent-execution-kind.test.ts \
      src/canon/agent-execution-kind.ui-parity.test.ts src/canon/a2a-grant-state.test.ts \
      src/player-one-db/schema.test.ts src/infra/device-code.test.ts src/infra/device-identity.test.ts \
      src/agents/sandbox/plugin-graph-singleton.test.ts
    pnpm test -- src/plugin-sdk/plugin-graph-budget.test.ts

Green on 2026-09-20 at `c00aa0085`: tsgo clean, 20 files / 231 tests, guard 12 tests.

The vault seam budget moved twice, each with its measurement in `src/plugin-sdk/budgets/vault.json`: +1 for the shared registration cache, +2 for the denial predicate and the canon vocabulary reaching it through the Vault refusal.

## What is NOT built

Chunk B stopped with the owner's half of pairing. Not built: the requester side (start a request, read the code through an authenticated call, claim the approval), the peer HTTP route under `installPlayerOneHttpRoutes` and its `registration-order.json` entry, the operator `a2a.*` RPCs, the agent management tool, publish and unpublish, and the minimal approval, code-entry and revoke UI. **Two instances cannot yet pair end to end.** The three card types are added, so section 02 can add its two.

For whoever writes the ingress: `authorizeA2aRequest` takes a REQUIRED `expectedOrigin` and the route must reconstruct the request URL to match it. The runtime already has host-allowlist and trusted-proxy forwarded-header handling, in `runtime/extensions/voice-call/src/webhook-security.ts:238-301`, and core cannot import an extension -- so reusing it means moving it into core behind a plugin-sdk subpath first, rather than writing a second one.

## Current retrieval

- an internal note
