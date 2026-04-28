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

Use one `main()` function and small helper functions:

```js
async function main() {
  const input = readInput();
  await status("Starting");
  const result = await runBusinessProcess(input);
  await saveResult(result);
}
```

Use a top-level catch that logs the error and exits non-zero. Do not call `saveResult` for a failed run unless the business flow explicitly wants a partial result.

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

Good schemas:

- require all fields the program depends on
- use enums for decisions
- disallow additional properties unless there is a reason
- include confidence or rationale only when the program uses it

## Final result

Save one final result with the data the operator or next system needs. Include counts, decisions made, escalations, and unresolved items where relevant.
