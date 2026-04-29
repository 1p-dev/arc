# JavaScript Artifact Guidelines

Use this reference when compiling a Flowdown `FLOW.md` into a Node artifact.

## Runtime assumptions

Easy starts the program with environment variables such as:

```text
EASY_FLOW_INPUT_JSON
EASY_RUN_ID
EASY_WORKSPACE_ID
EASY_FLOW_NAME
EASY_AGENT_ID
FLOWDOWN_RUNTIME_ENDPOINT
FLOWDOWN_CAPABILITY_GRANT
FLOWDOWN_CLI_PATH
FLOWDOWN_APP_DATA_DIR
FLOWDOWN_DEBUG
FLOWDOWN_DEBUG_LOG_PATH
```

Generated code should normally call the CLI at `FLOWDOWN_CLI_PATH`. If it is missing, fall back to `flowdown` on `PATH`.

For JavaScript artifacts, always launch the CLI with the current Node executable:

```js
spawn(process.execPath, [process.env.FLOWDOWN_CLI_PATH || "flowdown", command, ...args], options)
```

Do not spawn `FLOWDOWN_CLI_PATH` directly from JavaScript. Deployed `.mjs` files may not have executable file mode on every platform, even though they have a shebang.

## Recommended structure

The JavaScript target is just the current implementation target. Treat the artifact as a small maintainable app, not a one-off script. Use one `main()` function and small helper functions:

```js
async function main() {
  const input = readInput();
  const config = await loadConfig(input);
  await status("Starting");
  const result = await runBusinessProcess(input, config);
  await saveResult(result);
}
```

Use a top-level catch that logs the error and exits non-zero. Do not call `saveResult` for a failed run unless the business flow explicitly wants a partial result.

Normal generated files:

- `artifact.mjs`
- `default-config.json`
- `config.schema.json`
- `artifact.smoke.test.mjs`
- optional `src/*.mjs` helpers for integrations, database access, config, and business logic
- optional `src/schema.sql` when SQLite is used

## Configuration

Artifacts must accept JSON configuration without recompilation. Merge config in this order:

1. `default-config.json`
2. `FLOWDOWN_FLOW_CONFIG_JSON`
3. `FLOWDOWN_FLOW_CONFIG_PATH`
4. `EASY_FLOW_INPUT_JSON.config`

Validate the merged object against `config.schema.json` before doing work. Put tunable parameters in config: inbox names, batch limits, timeouts, retry counts, dry-run mode, notification destinations, API endpoint names, and similar operational values. Do not put secrets in config files committed with the artifact.

## Persistent app state

Use a real datastore for durable state. For local JavaScript artifacts, the normal choice is SQLite in `FLOWDOWN_APP_DATA_DIR`.

Use the app database for:

- processed source ids and idempotency keys
- cursors such as last seen email ids or webhook replay positions
- retry history
- durable mappings between provider events and business items
- app-specific audit tables that need to survive process restarts

Do not write to Easy's orchestration SQLite database directly. Easy's database owns run records, logs, progress, events, and final results. The generated app owns its own state database.

The app should create tables and indexes at startup and apply simple migrations. Tests should use a temporary data directory or database path.

## Runtime input shape

`readInput()` returns the parsed `EASY_FLOW_INPUT_JSON` object.

Manual starts may pass any documented JSON object. Provider-triggered starts always pass an envelope:

```js
{
  trigger: {
    kind: "trigger",
    providerId: "flow_provider_...",
    eventId: "flow_event_...",
    eventType: "email.received",
    occurredAt: "2026-04-29T10:15:00Z"
  },
  payload: {
    mailbox: "support",
    from: "customer@example.com",
    subject: "Help"
  }
}
```

Generated artifacts must read provider event business data from `input.payload`. `input.trigger` is metadata only. Do not read provider fields such as `mailbox`, `from`, `subject`, webhook body, or source record ids from the input root unless the source flow explicitly defines a manual input shape.

## Logging and debug mode

Generated artifacts must log continually to Flowdown during the run:

- `status` for current phase changes
- `progress` for batches and loops
- `log("info", ...)` for important business events
- `log("warn", ...)` for recoverable errors, retries, skips, and escalations
- `log("error", ...)` before non-zero failure exits
- `debugLog(...)` for internal details when debug mode is enabled

Support both `FLOWDOWN_DEBUG=1` and `--debug`. If `FLOWDOWN_DEBUG_LOG_PATH` is set, write JSONL debug entries to that file as well as sending debug-level Flowdown logs. Debug logs must avoid secrets, tokens, full credentials, and unnecessary customer data.

An `error` log can trigger runtime healing analysis. Include structured context that helps diagnose the failure, such as the phase, item id, retry count, and safe error message. Do not include secrets or full customer payloads.

## CLI wrapper

Use `spawnSync` only for very small scripts. Prefer async `spawn` for normal artifacts so large outputs cannot deadlock.

A CLI call succeeds only when the child exits with code `0`. Parse stdout as JSON when the command returns data.

Do not inspect CLI stdout with string matching for runtime state. Commands such as `heartbeat` return JSON like:

```json
{ "stopRequested": false }
```

String checks such as `stdout.includes("stopRequested")` or a regular expression over stdout are bugs because they treat `false` as a stop request. Parse the JSON and check the boolean value.

## Heartbeats

Call heartbeat in long loops or before expensive external work:

```js
const beat = await flowdownJson("heartbeat");
if (beat?.stopRequested === true) {
  await status(`Stopped: ${beat.reason || "requested"}`);
  process.exit(0);
}
```

## Structured agent calls

Write schemas as local JSON files or inline temporary files. Prefer local files when prompts or schemas are long.

If the Flowdown source says the default agent, a named agent, an LLM, or agent judgement must classify, review, draft, research, or decide something, implement a runtime agent call for that work. Do not downgrade a source-required agent call to local rules. Local rules may prepare the prompt context, apply hard safety limits, validate the agent response, and handle invalid or timed-out responses, but the required call still has to happen.

For raw LLM judgement that does not need tools, skills, workspace actions, domain memory, or a named specialist, omit `--agent` when calling `flowdown call-agent`. The runtime defaults omitted agent calls to `passthrough`, which is the low-overhead raw LLM path. Specify an agent id only when the source names one or the work needs that agent's tools, skills, or context.

Do not call the main agent or a named agent to perform deterministic IO such as reading email, sending Telegram, fetching a CRM record, writing a file, or querying a database. Implement those integrations directly through provider payloads, local clients, SDKs, APIs, runtime RPC, or configuration. If the capability is missing, report a compile gap.

Good schemas:

- require all fields the program depends on
- use enums for decisions
- disallow additional properties unless there is a reason
- include confidence or rationale only when the program uses it

## Final result

Save one final result with the data the operator or next system needs. Include counts, decisions made, escalations, and unresolved items where relevant.

If the Flowdown source names final result fields, treat those names as a strict contract. The compiled artifact must pass those exact fields to `saveResult`; do not rename them, omit empty lists, or replace them with equivalent-looking alternatives. If the source is unclear about the final result shape, stop and ask for clarification instead of inventing a new shape.

## Mini tests

Generate a focused test file with the artifact. It should not call live services or real LLMs. Use fake provider payloads, fake config, a mocked `flowdown` CLI, temporary app data directories, and fake structured agent responses. Cover at least:

- config loading and validation
- one successful business path
- one failure, skip, or escalation path
- final result shape
- structured agent response handling when the flow uses an LLM
