> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A agent sharing, section 01 chunk A: the request-auth profile, the identity model and the denied local resources

Round `.local/orchestration/2026-09-20-a2a-sharing/`, lane `{01}`, branch `lane/a2a-sharing`, worktree `<lanes-dir>/a2a-sharing`. Nothing was deployed and no tenant or dev-host state was touched.

## The decision: RFC 9421 HTTP Message Signatures, not DPoP and not a hand-rolled payload

The peer request-auth profile is **RFC 9421 HTTP Message Signatures over Ed25519, with an RFC 9530 `Content-Digest` binding the body**, through `http-message-signatures@1.0.6` (one dependency, `structured-headers`; ships its own types; published 2026-06-04). It lives in `runtime/src/a2a/request-auth.ts` and reaches no store, so the wire format cannot quietly acquire a database dependency.

Bound on every request: `@method`, `@authority`, `@path`, `content-type`, `content-digest`, plus the signature parameters `created`, `expires`, `keyid`, `alg`, `nonce`, `tag`. The tag is `player-one-a2a-v1` and it sits inside the signature base, so a signature minted for another Player One surface on the same host cannot be lifted into the A2A ingress.

Replay defence is three things and all three are load-bearing. A 60-second `created`/`expires` window with 5 seconds of clock tolerance, enforced by the library. A single-use `nonce` recorded in `1p.db` (`a2a_seen_nonces`) and refused on second sight, durable because a restart inside the window would otherwise reopen the hole. And an independent check that `Content-Digest` describes the bytes actually received, because RFC 9421 signs the header's VALUE and not the body: a verifier that calls `verifyMessage` and stops accepts a swapped body under a signature that checks out. That third one is the standard way to get 9421 wrong, and it is the test that bites.

Keys are Ed25519 and the key id is the SHA-256 of the raw public key, derived by `deriveDeviceIdFromPublicKey` in `runtime/src/infra/device-identity.ts` -- the same function the device identity uses, deliberately, because a second derivation lets one instance describe one key by two spellings while the peer row, the signature's `keyid` and the pairing approval all compare that string. The store derives the key id itself rather than accepting one from a caller, so a row whose id and key disagree cannot exist.

The instance identity is one key pair for the whole instance, at `<stateDir>/a2a/identity.json` through `runtime/src/canon/paths.ts`, mode 0600. One key authenticates every relationship; reusing the identity never reuses an approval, because approvals are separate grant rows.

Rotation: a peer key is that peer's identity, so a request signed by an unknown key id is `unknown_peer` and fails closed. There is no path that accepts a new key because an Agent Card advertised one; rotating a peer key needs a fresh human-approved pairing. Our own rotation moves the self peer row onto the new key in place (`moveA2aPeerToKey`, self rows only), so our publication ids survive and every peer has to re-pair.

### Why not DPoP on jose

`jose@6.2.3` is already resolved in the runtime tree through `@modelcontextprotocol/sdk`, and it is `@a2a-js/sdk` 1.1.0's only runtime dependency, so DPoP would have cost zero new packages and was seriously considered. It was rejected on the binding: RFC 9449 binds `htm` and `htu` and nothing else, and the A2A JSON-RPC transport puts every method on ONE URL with ONE verb, so a DPoP proof would bind essentially nothing about what was asked. Adding a body binding means adding a claim RFC 9449 does not register, which is the canonicalization the brief forbids inventing.

Also rejected: a bearer grant token alone (replayable by anyone who reads a log or a proxy buffer, and `docs/access.md` says URL or hash possession alone is insufficient); mTLS (correct in principle, impossible behind a TLS-terminating tenant ingress); and a hand-rolled canonical string in the style of `buildDeviceAuthPayloadV3` in `runtime/src/gateway/device-auth.ts` (it is the house pattern and it works for devices, but it is a canonicalization we would own, with no body binding and no standard for the other instance to implement against).

The accepted cost is library maintenance: `http-message-signatures` has one maintainer and a thinner release cadence than `jose`. The risk is bounded because RFC 9421 is a finished RFC, the wire format cannot move under us, and the surface used is four functions.

### The trap that will bite an operator, not a test

`@authority` and `@path` are reconstructed by the VERIFIER from the request it received. Behind a reverse proxy that rewrites host or path, the verifier reconstructs something the peer never signed and every request fails with a generic bad signature. This is the known operational trap of RFC 9421 and it is not hypothetical for a tenant behind an ingress. Chunk A keeps the reconstruction out of the profile entirely: `authorizeA2aRequest` takes the absolute URL the ingress decided on, and the ingress owns forwarded headers. Section 02 has exactly one site to teach.

### SDK hook facts for whoever mounts the transport

`@a2a-js/sdk` 1.1.0's client `AuthenticationHandler.headers()` takes NO arguments, so it cannot see the method, the URL or the body and cannot carry a body-binding signature. The client-side hook is the configurable `fetchImpl`, which receives the whole request; `runtime/src/a2a/signed-fetch.ts` is that shape (`createA2aSignedFetch`), and it also takes an `assertGrantUsable` callback so a revocation stops the next call of an exchange already under way. Anyone reaching for the auth handler will build something that verifies nothing.

Server side the SDK offers `UserBuilder = (req) => Promise<User>` and an optional `ServerCallContextBuilder`, both of which see the whole request. Player One's gateway is raw `node:http`, not express, so section 02 verifies on the raw `IncomingMessage` and calls `authorizeA2aRequest` before anything else.

## The data model: five facts, five lifecycles

`1p.db`, schema version 37, one version constant `A2A_SHARING_SCHEMA_VERSION` in `runtime/src/player-one-db/schema.ts`.

- `a2a_peers` -- an authenticated instance, identified by its Ed25519 key and nothing else. `is_self` marks our own row, which is what lets an export grant name a publication we host and what lets the authorize path RECOGNISE AND REFUSE a request signed by our own key. A public URL grants nothing, owner included.
- `a2a_published_agents` -- an agent offered at an A2A endpoint, by us or by a peer. `host_peer_id` is who runs it, so `host_agent_id` is namespaced by authenticated peer and two peers may publish the same name without colliding. Card URL and display name are mutable metadata, never identity.
- `a2a_grants` -- one human approval. `direction` is the AUTHORIZATION direction, never the transport direction: `export` means a grantee peer may call one of our publications, `import` means we may call one of theirs, and a reply travelling back down an export grant's connection is still that grant's traffic. A partial unique index enforces at most one LIVE grant per triple while keeping every revoked row for the audit trail. `revoked` is terminal; a second approval mints a new grant id, so a revived grant can never inherit a revoked one's conversations.
- `a2a_pairing_requests` -- the pending thing a human approves. Only the code's hash is stored. Bound to the exact peer, publication and direction, so two simultaneous opposite-direction requests cannot confirm one another. Chunk A models and stores it; chunk B implements the code lifecycle, copying `runtime/src/infra/device-code.ts` (32 random bytes, TTL prune on load, an attempt counter that burns the record on the last miss, constant-time compare, and an expired code indistinguishable from a guess).
- `a2a_imported_agents` -- the stable LOCAL canonical agent id an approved import registers as. Idempotent on the grant, so a reconnect or a retried approval returns the existing registration rather than adding a duplicate roster row.

Plus `a2a_seen_nonces` for the replay defence.

## The discriminator and the canon

`runtime/src/canon/agent-execution-kind.ts` now owns the execution-kind vocabulary (`embedded` | `acp` | `a2a`) AND the resource posture that follows from it. Before this there was no owner: the vocabulary lived in a zod union, a hand-written TS union, the generated schema and one literal comparison.

The second half is the part that matters. An execution kind decides whether the agent is a local resource principal. `embedded` and `acp` run here under this instance's configuration, so they are; `a2a` runs on somebody else's machine, so it is not. `resolveAgentExecutionKind` returns `null` for a kind this build does not recognise, and `agentRuntimeGrantsLocalResourcePrincipal` denies on null -- a boundary that answers "allow" for a value it did not understand is the defect the module exists to prevent.

`runtime/src/canon/a2a-grant-state.ts` owns the grant lifecycle and direction vocabulary, with `isA2aGrantUsable` as the one admission comparator (only `active`; anything unreadable denies).

The UI cannot import across the wire, so `ui/src/lib/agentExecutionKind.ts` is a pinned copy and `runtime/src/canon/agent-execution-kind.ui-parity.test.ts` fails when the two drift.

The `a2a` config entry deliberately carries NO sub-object. Which peer and which published agent an import belongs to is owned by `a2a_imported_agents`; a second copy in the config would be a second answer that a hand edit could put out of step with the grant. The zod union is `.strict()`, so `{type:"a2a", a2a:{...}}` is refused and a test pins that.

## Denial of local resources

Two canonical access boundaries, both clamped above everything else they do.

`runtime/src/knowledge/memory-system-access.ts` -- the imported clamp is HARDER than the sandbox clamp beside it. A jailed agent keeps its own primary Memory, because that Memory is ours and the agent runs here. An imported agent has no primary Memory of ours to keep, and a Memory Space that happens to carry its id as `ownerAgentId` is not evidence that it does -- honouring that would hand a remote peer a local memory by naming one. So the clamp denies everything including `primaryOwner`, and it runs before `primaryOwner` is computed. Project membership cannot reopen it because nothing below it runs.

`runtime/src/workspaces/access.ts` -- the clamp sits in `resolveWorkspaceCallerAccess`, the one verdict producer every other path derives from, plus a hard refusal at the four throwing entry points so an imported caller cannot even learn whether a Workspace exists. `listAccessibleWorkspaces` returns empty.

Which ids are imported comes from the canonical registration and nothing else (`runtime/src/agents/policy/imported-agents.ts`, cached on the config source key, mirroring `agents/sandbox/sandboxed-agents.ts`). It sits in `agents/policy/` and NOT in `src/a2a/` on purpose: both access boundaries are hot paths, and pulling the A2A protocol modules, the store and the signature library into their import graph to answer a one-field question is exactly the transitive-import defect the plugin-graph budget guard catches.

A forged caller id is handled at the other end: `authorizeA2aRequest` takes the addressed agent from the ROUTE and derives the executing local agent from the GRANT, never from the request body. A peer naming main, an operator or another agent in its payload changes nothing, and there is a test for it.

## Two environment findings other lanes need

**`pnpm install` cannot be run plainly from this worktree.** It aborts with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`, and setting `CI=true` would make it DELETE the shared checkout's `node_modules`. The cause, found by instrumenting a private copy of the pnpm bundle: `runtime/node_modules` is a symlink into `<repo-root>/runtime/node_modules`, pnpm resolves the virtual store through the symlink to the real path while `readModulesManifest` joins the worktree path, `checkCompatibility` sees "Unexpected virtual store location" for the root project and all 75 extensions, and the purge path is taken. The working recipe is to pin the virtual store to the REAL path:

    pnpm install --virtual-store-dir=<repo-root>/runtime/node_modules/.pnpm

That install reported `+12 -236`. The 236 removals were stale packages: the shared tree's `prunedAt` was 2026-09-02 and any install would have pruned them. `pnpm tsgo` was green before and after, so the shared tree is healthy; a sibling seeing unexpected module churn around this time has its explanation.

**`pnpm config:docs:check` is RED on this branch independently of any change.** With every one of this lane's source edits reverted, a regeneration still removes 79 `channels.email.*` paths and adds 13 `channels.*.inbound.unclaimed` paths against the baseline committed on 2026-09-17. The generator reads bundled extensions from `dist/`, which in this worktree is a symlink to a shared build from 2026-09-17, so regenerating here bakes a stale build's view of the extension surface into a committed file. This lane therefore did NOT commit `runtime/.generated/config-baseline.*`; `src/config/schema.base.generated.ts` was regenerated and IS committed, because that one derives from source only and its diff is exactly the `a2a` literal plus the two help strings. The doc baseline needs regenerating by somebody with a current build before release.

## Verification recipe

From `runtime/`, everything under `bash ../scripts/lock.sh run --for 10 test-runner "<what>" -- ...`:

    pnpm tsgo
    pnpm test -- src/a2a/request-auth.test.ts src/a2a/service.test.ts src/a2a/local-resource-denial.test.ts src/a2a/sdk-pin.test.ts src/canon/agent-execution-kind.test.ts src/canon/agent-execution-kind.ui-parity.test.ts src/canon/a2a-grant-state.test.ts src/player-one-db/schema.test.ts
    pnpm test -- src/plugin-sdk/plugin-graph-budget.test.ts

Green on 2026-09-20: tsgo clean, 8 files / 107 tests, guard 12 tests. Also green: `src/workspaces/access.job-ref-spelling.test.ts` and `src/gateway/session-utils.test.ts` (27 + 55), and from `platform-tests/`, `unit/memory-system-effective-access.test.ts` with `unit/agent-provision-allowed-keys.test.ts` (23).

The two load-bearing cases were proved to bite by mutation, inside the lock with a restore trap, printing baseline and restore counts: baseline 30/30 green; commenting out the independent `Content-Digest` check turned 2 red; commenting out the imported clamp in `resolveMemorySystemAccess` turned 3 red; restore returned 30/30 green.

## What is NOT done

Chunk A only. No pairing code lifecycle, no publish or request or approve or revoke service, no UI, no tools, no transport mount, no agent card, no reciprocal-lifecycle work. `@a2a-js/sdk` is a pinned dependency with a compatibility test and no importer yet; section 02 is the first consumer.

## Current retrieval

- an internal note
- an internal note
