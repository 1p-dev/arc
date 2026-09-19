# Two-instance A2A harness

The foundation every scenario in [section 07](../../../planning/a2a-agent-sharing/sections/07-validation.md) runs on: two Easy instances that share nothing, and a deterministic A2A peer to put beside either of them.

There is no A2A production code here and no pairing or message assertion. Those arrive with sections 01 and 02; this layer exists so they have something honest to run on.

## What is here

| File | What it is |
|---|---|
| [easy-instance.ts](easy-instance.ts) | `startEasyInstance`, `startEasyInstancePair`. Composes the three below into one handle. |
| [instance-roots.ts](instance-roots.ts) | Where an instance keeps things: the temp roots, the child's environment, and the canon's answer for the rest. |
| [instance-process.ts](instance-process.ts) | `spawnGateway`, `stopGateway`, `getFreePort`. Boot, readiness and teardown of one child. |
| [instance-clients.ts](instance-clients.ts) | `connectOperatorClient`, `tryConnectWithToken`. Everything that speaks to a running instance. |
| [deterministic-peer.ts](deterministic-peer.ts) | `startDeterministicPeer`: the SDK proof's peer as a child process, with `received()` and `stop()`. |
| [instance-isolation.e2e.test.ts](instance-isolation.e2e.test.ts) | The check that must fail the day the pair starts sharing a root or an auth boundary. |
| [instance-restart.e2e.test.ts](instance-restart.e2e.test.ts) | An instance goes away and comes back onto its own state, and its neighbour does not notice. |
| [deterministic-peer.e2e.test.ts](deterministic-peer.e2e.test.ts) | The peer fixture on its own, with no gateway boot. |

## Running it

The e2e project selects `test/**/*.e2e.test.ts`, so these are in the tier already:

```sh
cd runtime && npx vitest list --config vitest.e2e.config.ts --filesOnly | grep test/a2a
bash scripts/lock.sh run --for 15 test-runner "<lane>: a2a harness" -- \
  bash -c 'cd runtime && pnpm run test:e2e test/a2a/'
```

The peer needs its own dependencies, which are not part of any workspace and are installed once:

```sh
cd planning/a2a-agent-sharing/sdk-proof && npm ci --ignore-scripts --no-audit --no-fund
```

## The two decisions worth knowing

**A child process per instance, booted from source.** The canon resolver reads the environment at call time and the stores behind it are module-level singletons, so two gateways in one Node process resolve one state dir whatever the test stages: in-process isolation is not available at any price. The child runs `src/index.ts` through `tsx` rather than `dist/index.js`, because in a lane worktree `runtime/dist` is a symlink into the shared checkout and a harness for unmerged code cannot boot someone else's build.

**`@a2a-js/sdk` stays out of `runtime/package.json`.** It is pinned at 1.1.0 in [sdk-proof](../../../planning/a2a-agent-sharing/sdk-proof/package.json) with its own lockfile, and the peer runs there so Node resolves it there. Whether the runtime takes an A2A dependency for production is section 01's call, and a test fixture must not settle it. A separate process is also the shape a real peer has, which makes "peer down" a `stop()`.

## What does NOT survive a restart

The child is given `VITEST=1`, because `canon/test-gateway-mode.ts` grants the minimal boot only to a process that looks like a test run. `config/sessions/sessions-db.ts:114-122` reads that same marker and puts the session store in `":memory:"`, so an instance's SESSION STORE dies with its process. Transcripts, agents, workspaces and config are files and survive. A scenario that needs a durable session store across a restart must boot with `EASY_TEST_MINIMAL_GATEWAY: "0"` and pay for a full boot, which is several times slower.

## Paths come from the canon

The fixture sets `EASY_HOME` and `EASY_STATE_DIR` and then asks [`src/canon/paths.ts`](../../src/canon/paths.ts) where that instance's config file, config home and workspaces root are. No path is spelled here, and the state dir deliberately sits outside the config home so the pair reproduces the k8s layout where the two diverge.
