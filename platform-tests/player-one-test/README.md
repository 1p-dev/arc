# player-one-test

Test harness library for Player One runtime systems. Three channels: WebSocket RPC, SSH server inspection, agent trace collection.

## Install

```bash
npm install  # from this directory
npm run build
```

## API

### `GatewayTestClient`

WebSocket + HTTP client. Handles Ed25519 device auth and v3 protocol.

```typescript
import { GatewayTestClient } from "player-one-test";

const client = new GatewayTestClient({
  wsUrl: "wss://player-one.gateway:18789",
  httpUrl: "https://player-one.gateway:18789",
  token: "your-token",
});

await client.connect();

// WebSocket RPC
const jobs = await client.request("job.list", {});

// HTTP tool invocation (bypasses agent, calls tools directly)
const result = await client.invokeTool("job_create", { title: "...", description: "..." });

// Send a message to an agent session (triggers LLM)
await client.sendMessage("session-key", "Hello");

// Subscribe to agent events
const unsub = client.onEvent({ sessionKey: "..." }, (event) => { ... });

client.close();
```

### `GatewaySSH`

SSH shell into the runtime host. Query DB, read config, check processes.

```typescript
import { GatewaySSH } from "player-one-test";

const ssh = new GatewaySSH({ host: "player-one.gateway", username: "operator" });
await ssh.connect();

// Run any command
const output = await ssh.exec("ls -la ~/.1p/");

// Query the orchestration database
const rows = await ssh.queryDb("SELECT * FROM jobs WHERE status = 'active'");

// Read runtime config
const config = await ssh.gatewayConfig();

// Check service status
const running = await ssh.isGatewayRunning();

// Read logs
const logs = await ssh.gatewayLogs(50);

// List Docker containers
const containers = await ssh.listDockerContainers();

ssh.close();
```

### `TraceCollector`

Captures agent event streams and builds structured trace trees.

```typescript
import { TraceCollector } from "player-one-test";

const collector = new TraceCollector(client);
collector.collect("session-key");

// ... trigger agent action ...

const trace = await collector.waitForCompletion(60_000);
// trace.toolCalls: ["job_create", "task_add", ...]
// trace.events: [{ type: "lifecycle:start", ... }, { type: "tool_call", toolName: "...", ... }]
// trace.children: [childTrace, ...]

collector.stop();
```

### Trajectory assertions

Assert on tool call sequences in a `Trace`:

```typescript
import { expectToolCalled, expectToolNotCalled, expectToolCalledBefore, expectNoForbiddenTools } from "player-one-test";

expectToolCalled(trace, "job_create");
expectToolNotCalled(trace, "bash");
expectToolCalledBefore(trace, "task_add", "task_complete");
expectNoForbiddenTools(trace, ["bash", "write_file", "exec"]);
expectToolCalledWithArgs(trace, "job_create", { title: "My Job" });
expectToolCallCount(trace, "sessions_spawn", 3);
expectTraceCompleted(trace);
```

### Server assertions (SSH)

Assert on server-side state via SSH:

```typescript
import { expectJobInDb, expectGatewayRunning, expectDbTablesExist, expectToolDenied } from "player-one-test";

await expectGatewayRunning(ssh);
await expectDbTablesExist(ssh, ["jobs", "tasks", "runs"]);
await expectJobInDb(ssh, jobId, { status: "active" });
await expectToolDenied(ssh, "canvas");
await expectSkillsSynced(ssh, ["job-triage", "job-coordinator"]);
```

### Fixtures

Create test data without LLM calls:

```typescript
import { createTestJob, createTestRun, addTestTask, cleanupJob } from "player-one-test";

const job = await createTestJob(client, { title: "Test" });
const run = await createTestRun(client, job.id);
const task = await addTestTask(client, job.id, run.runId);
// ... test ...
await cleanupJob(client, job.id);
```

### Setup helpers

```typescript
import { createTestContext, teardownTestContext } from "player-one-test";

// Creates client + ssh + collector, connects both
const ctx = await createTestContext();
// ctx.client, ctx.ssh, ctx.collector

await teardownTestContext(ctx);
```

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PLAYER_ONE_URL` | Yes | -- | Runtime URL (e.g. `player-one.gateway:18789`) |
| `PLAYER_ONE_TOKEN` | Yes | -- | Runtime auth token |
| `GATEWAY_SSH_HOST` | No | `player-one.gateway` | SSH host |
| `GATEWAY_SSH_USER` | No | `operator` | SSH username |
| `GATEWAY_SSH_KEY` | No | `~/.ssh/id_ed25519` | SSH private key path |
| `TEST_TIMEOUT_MS` | No | `30000` | Default request timeout |
