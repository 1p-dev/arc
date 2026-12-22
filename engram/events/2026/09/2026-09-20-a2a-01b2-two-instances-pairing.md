> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 01, second half of chunk B: two instances actually pair, and the four things that stopped them

Round `.local/orchestration/2026-09-20-a2a-sharing/`, lane `{01}`, branch `lane/a2a-sharing`, commits `7e5e0b5db` through `6b38f88e8`. Nothing deployed; no tenant or dev-host state touched. The end-to-end test is `runtime/test/a2a/pairing-journey.e2e.test.ts` and it is green.

## What the end-to-end test found that 231 unit tests did not

Four defects, and every one of them was invisible to a suite that never boots a gateway or crosses a socket. They are worth recording individually because each is a class, not an incident.

**A factory call at module scope inside an import cycle.** Three modules built their agent-entry cache when the module evaluated. Under vitest that works. Under the real CLI loader the gateway dies at boot with `TypeError: __name is not a function`, which names an esbuild helper and says nothing about a cycle: the helper is defined after the cyclic import has already run the factory. The fix is to build on first use. The general shape: anything a module DOES at evaluation time, rather than declares, is running inside whatever import cycle it sits in, and the bundler's own prelude may not be there yet.

**The moved URL reconstruction dropped the path.** `reconstructForwardedRequestUrl`, moved out of the telephony webhooks so the A2A ingress and voice-call share one host-injection guard, parsed `ctx.url` with `new URL(ctx.url)` and no base. On a raw `node:http` request `req.url` is a PATH, so that throws, and the `catch` fell back to `"/"`. Voice-call only ever compared hosts, so the path being wrong was invisible there for as long as it existed. The A2A verifier signs `@path`, so the ingress reconstructed a URL the peer never signed and refused every request as `bad_signature` with a signature that was perfectly good. **Moving code changes which of its properties are load-bearing**, and the property that was slack in the old caller is the one to test in the new one.

**And the test that catches it has to cross the join.** Every test of the signature profile handed the verifier the same URL string the signer signed, which is why all of them passed. The one that bites is `src/a2a/http/request-url.round-trip.test.ts`: sign, send over a real socket, reconstruct with the route's own resolver, verify. It runs in under a second and is the cheapest thing that could have found this.

**Authority is not capability.** `resolveImportedA2aTarget` answered `dispatchable: true` for a freshly paired import, because the grant was live. Nothing on the instance can carry a turn to a peer until section 02 lands the adapter, so the roster was promising reach it does not have. One constant in the contract, `A2A_REMOTE_DISPATCH_AVAILABLE`, now answers the capability half, and the row reads `no_transport`. 02 flips one line and the roster, the management tool and the Connections page change together.

## What the harness could not tell us, and what a full boot really does

`{07}`'s two-instance fixture is sound and the following are not defects in it; they are facts about the RUNTIME that any full-boot test has to arrange around.

**A gateway restarts itself a minute after a first full boot.** Provisioning the default agents and syncing skills both WRITE the config, the watcher reads a `plugins` change, and `server-reload-handlers.ts` answers it with a restart. `/healthz` came up long before that, so the fixture hands back an instance that drops its listener later, which the peer on the other side sees as `ECONNREFUSED` to an address that answered a moment earlier.

**And the restart is a NEW PROCESS by default.** `restartGatewayProcessWithFreshPid` respawns and exits unless `PLAYER_ONE_NO_RESPAWN=1`. A test harness then SIGKILLs a pid that is already gone while the successor keeps the port: an orphan gateway per instance, a `port is still held` teardown failure, and about 800 MB of resident memory each. Twelve of them accumulated over a morning of runs on this box before anybody noticed.

**`gateway.reload.mode: "off"` is a trap.** It stops the restart and stops everything else with it: the boot's own config writes never reach the running config, so the agents provisioning creates are invisible to the process that created them, and publishing one answers `unknown_agent`. `hot` is the setting that means what a test wants: apply what can be applied, ignore what would need a restart.

**Ready is not provisioned.** `/healthz` answers well before the default agents exist, so a test that names an agent has to wait for the roster rather than for the port.

**And `main` is not an agent on a fresh home.** `listAgentIds` answers `[main]` while `agents.list` is EMPTY, through the default-id fallback, and a full boot provisions `general`, `passthrough`, `flowdown-compiler`, `engram` and `coordinator`. The moment that list is written, `main` stops being in it. So a test that waits for `main` in the roster is satisfied by the FALLBACK, and the call a few milliseconds later reads the provisioned list and answers `unknown_agent`. It cost two red runs, one of them after the run before it had been green, which is the signature of a race read as a flake. Wait for an agent that only exists once the real list is written, and name that one.

## What the signed request still cannot tell the requester

A revocation does not reach the other side in section 01. The owner ends the grant, its status endpoint answers `unknown` to that peer from then on, and the requester's own roster row still reads `no_transport` because nothing told it. It learns on its next real request, and the thing that makes one is 02's transport. The end-to-end test asserts that rather than dressing it up, and the assertion is the place the limitation is written down.

The other honest gap, unchanged from the first half: the owner's public key is recorded UNVERIFIED from its reply to the pairing request. Our request was signed, so the owner knows who asked; nothing proves the key in the reply belongs to whoever answered. What proves it is the owner's next signed request, which fails closed against the recorded row. An active MITM inside TLS during the pairing itself could substitute it in both the reply and the status reply. Closing it means the owner signing its replies, which is 02's transport to design.

## Refusals a page can branch on

The Connections lane was slicing machine tokens out of `error.message`, because `error.code` is `INVALID_REQUEST` for every A2A refusal. The token now rides in `error.details.reason` as well, the message is unchanged for a log and a CLI, and parameter mistakes deliberately carry no token: they are a programming error, not an operator refusal. The vocabulary has one owner in `runtime/src/a2a/contract.ts` and a parity pin over the UI's copies, in the shape of `canon/agent-execution-kind.ui-parity.test.ts`. The single refusal the page cannot say yet is named in the test and asserted to still be missing, so the gap list shrinks rather than rots.

## The ladder

From `runtime/`, under `bash ../scripts/lock.sh run --for <min> test-runner "<what>" -- ...`:

    pnpm tsgo
    npx vitest run src/a2a src/gateway/server-methods/a2a.contract-parity.test.ts src/gateway/method-scopes.test.ts \
      src/gateway/server-methods-list.test.ts src/gateway/protocol/index.test.ts \
      src/agents/tools/a2a-connections.test.ts src/infra/net/forwarded-request-url.test.ts \
      extensions/voice-call/src/webhook-security.test.ts
    pnpm test -- src/plugin-sdk/plugin-graph-budget.test.ts
    npx vitest run --config vitest.e2e.config.ts test/a2a/pairing-journey.e2e.test.ts

The e2e is excluded from the default vitest config (`**/*.e2e.test.ts`) and needs `--config vitest.e2e.config.ts`. It costs about 145 seconds: two full boots, a second pair of boots on the settled config, and roughly 30 seconds of journey.

## Current retrieval

- an internal note
- an internal note
