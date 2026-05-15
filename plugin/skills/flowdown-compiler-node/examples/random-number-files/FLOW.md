# Flow: random-number-files

> Exercise the Flowdown runtime CLI by asking a passthrough agent for three haiku-and-random-number items, writing them into three files, and recording the run through every CLI surface.

## Trigger

Manual run.

## Inputs

- `outputDir` - required directory path where the three files must be written.
- `filePrefix` - optional file name prefix. If omitted, use `haiku-number`.

## Requires

- `agent:passthrough` - returns one strict JSON response containing three haikus and three random numbers.
- `file:outputDir` - create the output directory if it does not exist and write files into it.

## Healing
This demo is safe to heal only for generated artifact bugs, local file output issues, and CLI wiring mistakes that do not change the requested outputs.

### Safe to fix
- Repair generated JavaScript error handling, logging, debug output, file-writing mechanics, and CLI invocation shape.
- Fix schema validation or prompt wording only if the required output remains exactly three haiku-and-random-number items.

### Warn operator
- Notify the operator before changing output count, output file names, the passthrough agent, schema shape, or file output directory.
- Notify the operator if the agent repeatedly returns invalid content or files cannot be written after the specified failure handling.

### Notes
The healing system must preserve every CLI surface call and must not bypass strict JSON validation or heartbeat checks.

## Steps

### Prepare output

Validate that `outputDir` is a non-empty string. Create the directory if it does not exist.

If `outputDir` is missing or invalid, log the problem and fail the run.

Emit a runtime event named `output_prepared` after the output directory is ready.

### Ask for haikus and random numbers

Ask the `passthrough` agent to return exactly three items. Each item must contain one random integer between 1 and 100 and one original three-line haiku.

The agent must return strict JSON matching this shape:

```json
{
  "items": [
    {
      "index": 1,
      "randomNumber": 42,
      "haiku": {
        "line1": "Morning code wakes up",
        "line2": "Quiet logs cross the runtime",
        "line3": "Three files hold the proof"
      }
    }
  ]
}
```

If the agent call times out, fails, or does not return valid schema data, log the problem and fail the run.

Emit a runtime event named `haiku_numbers_received` after all three items are validated.

### Write files

Loop exactly three times, once for each returned item.

For each item:

- check heartbeat before writing
- write a JSON file named `<filePrefix>-<index>.json`
- include that item's random number and haiku in the file
- log the file path that was written
- update progress

If any file cannot be written, log the problem and fail the run.

After the loop, use the generic runtime RPC command to emit an event named `cli_rpc_surface_checked`. This confirms that the artifact can use both specific CLI commands and the generic `flowdown rpc` command.

### Save result

Save a final result containing:

- the three haiku-and-random-number items
- the output directory
- the three file paths
- the number of files written

Then stop successfully.

## CLI surfaces required

The compiled artifact must use every current local Flowdown CLI command at least once:

- `flowdown log`
- `flowdown status`
- `flowdown progress`
- `flowdown event`
- `flowdown call-agent`
- `flowdown result`
- `flowdown heartbeat`
- `flowdown rpc`
