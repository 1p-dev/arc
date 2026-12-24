# Compile Report: random-number-files

## Files generated

- `FLOW.md` - readable Flowdown source specification that requires every current `flowdown` CLI command to be used.
- `random-number-files.mjs` - compiled Node JavaScript artifact.
- `random-number.schema.json` - strict JSON Schema used for the passthrough agent call. The filename is kept stable for the example, but the schema now returns three haiku-and-random-number items.

## Runtime methods used

- `flow.runtime.log`
- `flow.runtime.updateStatus`
- `flow.runtime.setProgress`
- `flow.runtime.heartbeat`
- `flow.runtime.callAgent`
- `flow.runtime.saveResult`

## Healing policy carried forward

The source `## Healing` policy allows fixes for generated JavaScript bugs, local file output issues, logging/debug output, CLI invocation shape, and schema or prompt wording only when the output remains exactly three haiku-and-random-number items. It requires operator notification before changing output count, output file names, agent selection, schema shape, or file output directory.

## CLI commands touched

- `flowdown log`
- `flowdown status`
- `flowdown progress`
- `flowdown event`
- `flowdown call-agent`
- `flowdown result`
- `flowdown heartbeat`
- `flowdown rpc`

## Source gaps found

None. The source specifies the required input, optional file prefix default, agent, schema shape, loop count, file names, runtime events, generic RPC event, failure behaviour, required CLI surfaces, and final result.

## Assumptions made

None that affect behaviour. The artifact uses the literal `passthrough` agent required by the source.

## How to run

Start the artifact through `flow.runs.start` with:

```json
{
  "workspaceId": "ws_example",
  "flowName": "random-number-files",
  "agentId": "passthrough",
  "artifact": {
    "command": "node",
    "args": ["runtime/assets/skills/flowdown-compiler-node/examples/random-number-files/random-number-files.mjs"],
    "cwd": "."
  },
  "input": {
    "outputDir": ".local/flowdown-random-number-example",
    "filePrefix": "haiku-number"
  }
}
```

For debug mode, include artifact env:

```json
{
  "FLOWDOWN_DEBUG": "1",
  "FLOWDOWN_DEBUG_LOG_PATH": ".local/flowdown-random-number-example/debug.jsonl"
}
```

## Second-sweep revalidation

- Every source step is implemented.
- The single passthrough agent call uses strict JSON Schema.
- The agent response must contain exactly three haiku-and-random-number items.
- The loop runs exactly three times, once per returned item.
- Each file contains one haiku and one random number.
- Every file write checks heartbeat first, logs the file path, and updates progress.
- Specific runtime events are emitted through `flowdown event`.
- The generic `flowdown rpc` surface emits `cli_rpc_surface_checked`.
- Every current CLI command is touched at least once.
- Missing or invalid `outputDir` fails the run.
- Agent timeout/failure/invalid item data fails the run.
- Directory and file write errors fail the run.
- Final result contains all haiku-and-random-number items, output directory, file paths, and count.
- Debug mode is controlled by `FLOWDOWN_DEBUG=1` or `--debug`.
- Local debug JSONL is written only when `FLOWDOWN_DEBUG_LOG_PATH` is provided.
