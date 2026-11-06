# A2A SDK proof

A small transport feasibility test for the [agent-sharing plan](https://github.com/example-org/private-repo/blob/main/1p/plans/a2a-agent-sharing/PLAN.md). It uses the official `@a2a-js/sdk` 1.1.0 client, discovery handler, request handler and JSON-RPC/SSE transport with Express 5.2.1. The deterministic peer listens only on `127.0.0.1` at an ephemeral port; tests close every server. No models, tenants or external services are involved.

## Run

Requires Node 20 or later. Install only inside this directory; the package and lockfile are independent of the runtime's dependencies.

```sh
cd fixtures/a2a-peer
npm ci --ignore-scripts --no-audit --no-fund
node --check sdk.test.mjs
bash ../../scripts/lock.sh run --for 2 test-runner "a2a: isolated SDK proof" -- npm test
```

## What passed

Three real-HTTP tests pass:

- A peer asks a question with `INPUT_REQUIRED`; the answer continues the same task/context. A later request creates a new task while retaining that context.
- An independent chat gets a different context. A newly constructed client can continue the first context and retrieve its completed task.
- Binary bytes travel to the peer and back in an artifact over SSE, preserving filename, media type, task/context attribution and byte content. The returned file is also available through task retrieval.

The SDK owns serialization and streaming. In this version, generated values expose `fromJSON`/`toJSON`, not `fromPartial`. The JavaScript representation uses `content: { $case, value }` and numeric enums; JSON parts use `text`/`raw` fields. Keep those conversions inside the SDK boundary. Received binary values can be `Uint8Array`; compare bytes rather than requiring a Node `Buffer` prototype.

## Limits and next step

This fixture has an in-memory task store and test-only anonymous access. It is not a Player One service and must not be mounted in the gateway. Client recreation is tested; server restart and durable conversation history are not. There is no native transcript adapter, public-output sanitizer, pairing, key authentication, revocation, file authorization, monitoring webhook or UI implementation here. Small inline test files do not settle the production large-file transfer design.

Next implement Player One's durable connection/context-to-chat mapping and human pairing, then a direct/teammate round trip through one runtime adapter. That integration needs its own authorization, persistence, output-exclusion and delivery tests. The fixture verifies the protocol assumptions without changing shared runtime dependencies or inventing a protocol implementation.
