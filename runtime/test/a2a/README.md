# Two-instance A2A harness

The foundation every scenario in [section 07](https://github.com/example-org/private-repo/blob/main/1p/plans/a2a-agent-sharing/sections/07-validation.md) runs on: two Player One instances that share nothing, and a deterministic A2A peer to put beside either of them.

There is no A2A production code here and no pairing or message assertion. Those arrive with sections 01 and 02; this layer exists so they have something honest to run on.

## What is here

| File | What it is |
| --- | --- |
| [player-one-instance.ts](player-one-instance.ts) | `startPlayerOneInstance`, `startPlayerOneInstancePair`. Composes the three below into one handle. |
| [instance-roots.ts](instance-roots.ts) | Where an instance keeps things: the temp roots, the child's environment, and the canon's answer for the rest. |
| [instance-process.ts](instance-process.ts) | `spawnGateway`, `stopGateway`, `getFreePort`. Boot, readiness and teardown of one child. |
| [instance-clients.ts](instance-clients.ts) | `connectOperatorClient`, `connectSignedInOperator`, `tryConnectWithToken`, `waitForProvisionedAgent`. Everything that speaks to a running instance; the signed-in client is what a password re-check needs. |
| [deterministic-peer.ts](deterministic-peer.ts) | `startDeterministicPeer`: the SDK proof's peer as a child process, with `received()` and `stop()`. |
| [instance-isolation.e2e.test.ts](instance-isolation.e2e.test.ts) | The check that must fail the day the pair starts sharing a root or an auth boundary. |
| [instance-restart.e2e.test.ts](instance-restart.e2e.test.ts) | An instance goes away and comes back onto its own state, and its neighbour does not notice. |
| [instance-full-boot.e2e.test.ts](instance-full-boot.e2e.test.ts) | The slow one: a full-boot instance keeps a session across a restart, in a real `sessions.db`. |
| [deterministic-peer.e2e.test.ts](deterministic-peer.e2e.test.ts) | The peer fixture on its own, with no gateway boot. |
| [paired-conversation.ts](paired-conversation.ts) | `startPairedConversation`: two full-boot instances, paired, with a conversation open and a host that can answer. The state every section 02 scenario starts from. |
| [recording-proxy.ts](recording-proxy.ts) | Records what crossed. It cannot sit in front of a PAIRING -- see below -- so it is off by default. |
| [file-transfer-steps.ts](file-transfer-steps.ts) | What the two file journeys share: a chat's transfer entries, an instance's own transfer rows, attaching files as the browser does, and waiting without mistaking a busy instance for an answer. |
| [file-transfer-restart.e2e.test.ts](file-transfer-restart.e2e.test.ts) | A set survives either instance killed with SIGKILL in the middle of it: the precondition read off the dead (or living) database, `recovered` said once, and no finished file fetched again, counted at a proxy in front of the importer. |
| [conversation-round-trip.e2e.test.ts](conversation-round-trip.e2e.test.ts) | A person's message reaching an agent on the other instance, and the answer coming back. The file section 02's flip rests on. |
| [conversation-continuity.e2e.test.ts](conversation-continuity.e2e.test.ts) | The same two chats after either instance restarts, and the truth reaching the person after a revocation. |
| [backup-full-restore.e2e.test.ts](backup-full-restore.e2e.test.ts) | A full backup of a seeded instance restored into a fresh one by download and drop: preview, apply, the restart that finishes it, Go live, and the refusal of an instance in use. |

## Running it

The e2e project selects `test/**/*.e2e.test.ts`, so these are in the tier already:

```sh
cd runtime && npx vitest list --config vitest.e2e.config.ts --filesOnly | grep test/a2a
bash scripts/lock.sh run --for 15 test-runner "<lane>: a2a harness" -- \
  bash -c 'cd runtime && pnpm run test:e2e test/a2a/'
```

The peer needs its own dependencies, which are not part of any workspace and are installed once:

```sh
cd fixtures/a2a-peer && npm ci --ignore-scripts --no-audit --no-fund
```

## The two decisions worth knowing

**A child process per instance, booted from source.** The canon resolver reads the environment at call time and the stores behind it are module-level singletons, so two gateways in one Node process resolve one state dir whatever the test stages: in-process isolation is not available at any price. The child runs `src/index.ts` through `tsx` rather than `dist/index.js`, because in a lane worktree `runtime/dist` is a symlink into the shared checkout and a harness for unmerged code cannot boot someone else's build.

**`@a2a-js/sdk` stays out of `runtime/package.json`.** It is pinned at 1.1.0 in [the peer fixture](../../../fixtures/a2a-peer/package.json) with its own lockfile, and the peer runs there so Node resolves it there. Whether the runtime takes an A2A dependency for production is section 01's call, and a test fixture must not settle it. A separate process is also the shape a real peer has, which makes "peer down" a `stop()`.

## What a full-boot instance does on its own

It restarts itself about a minute in. Provisioning and skills-sync write the config, and the watcher answers a `plugins` change with a restart. The fixture handles the three consequences so a test does not have to:

- `PLAYER_ONE_NO_RESPAWN=1` keeps that restart in process, so the pid the fixture holds stays the pid that runs. Without it the successor takes a fresh pid, the teardown kills a corpse, and the survivor keeps the port -- one orphan gateway per run at about 800 MB.
- The child is spawned `detached` and torn down by process GROUP, and teardown fails loudly if anything still holds the port.
- `gateway.reload.mode` is written as `"hot"`. Never `"off"`: that also stops the boot's own writes reaching the running config, so provisioned agents stay invisible to the process that created them.

`/healthz` is up long before any of this, so a test that needs agents waits with `waitForProvisionedAgent(instance)` -- and waits for `general`, not `main`, which exists on a fresh home only through the default-id fallback.

`env` may be a callback receiving `{ port, httpUrl, wsUrl }`, which is how an instance is told its own public URL without a second boot.

## Two boot modes

`boot: "minimal"` is the default and is what almost everything should use: about 13 s warm, forty side systems skipped. One of the skipped systems is `installPlayerOneRegistrations` (`gateway/server.impl.ts`, inside the `!minimalTestGateway` block), which registers the Player One runtime methods, every `backup.*` among them: a minimal child answers those with "unknown method", so a journey that calls them boots `full`.

`boot: "full"` is the real boot, for the one thing minimal cannot show. A minimal child carries `VITEST=1`, because `canon/test-gateway-mode.ts` grants the minimal boot only to a process that looks like a test run, and `config/sessions/sessions-db.ts:114-122` reads that same marker and puts the session store in `":memory:"`. So a minimal instance has no `sessions.db` at all and its sessions die with the process, while its transcripts, being files, survive. Full boot removes the markers instead of setting a flag, which turns the minimal boot off and gives the child a real `<stateDir>/sessions.db` in one move.

Measured on the dev box: **79 s to boot cold, 27 s to come back, 139 s end to end**, against 13 s for a minimal instance. The repo's own `test:gateway:full-boot` lane budgets 300 s for one full boot, so the fixture's timeouts are scaled from that rather than from what this box happened to do. Take it only when the assertion needs durable state.

The markers to scrub are plural, and that is the trap. The child's environment is built from the runner's `process.env`, and `test/setup.ts` reaches `test/test-env.ts:121`, which sets `PLAYER_ONE_TEST_FAST=1` for every vitest run here. `sessionsDbPath()` honours it exactly as it honours `VITEST`, so a child that inherits it keeps the in-memory store however carefully `VITEST` is removed -- while a standalone probe under plain `node`, where nothing sets it, works perfectly and proves nothing.

## A proxy cannot sit in front of a pairing

Measured both ways on 2026-09-20: with a recording proxy interposed -- the owner told the proxy's URL is its public URL, so the share link names it and the peer signs for it -- `a2a.pair.approve` answers `invalid_code`; with the proxy out of the path and nothing else changed, the same setup pairs. Which field of the spoken code's transcript the proxy disturbs is not established; what matters is that nothing should be weakened to make the instrument work.

So assert the wire where it is legitimate: on the RECEIVING instance, which is where "what the peer actually received" lives anyway -- its hosted chat's transcript, built from the message that arrived, and its provider captures, which are what its model was handed.

In front of the REQUESTER is a different placement, and the restart journey uses it (`requesterBehindProxy` in `paired-conversation.ts`) to count the owner's file requests: the requester is the side that pastes the link, so the share link is untouched, and the requester's own public address, which the owner fetches from and signs for, becomes the proxy's. Whether a pairing survives this placement is measured by that journey's setup, not assumed. The proxy survives either side being killed mid-stream.

## Paths come from the canon

The fixture sets `PLAYER_ONE_HOME` and `PLAYER_ONE_STATE_DIR` and then asks [`src/canon/paths.ts`](../../src/canon/paths.ts) where that instance's config file, config home and workspaces root are. No path is spelled here, and the state dir deliberately sits outside the config home so the pair reproduces the k8s layout where the two diverge.
