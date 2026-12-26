# Reference flow: cli-inspect

The v5 reference for the **local-CLI-interaction** shape. On a human-written
trigger, the artifact runs a whitelisted local command-line tool, captures
its output, funnels that output to an LLM to interpret, then tells the
operator what it means. Built by copying `approval-request`, so the
structure, separation, logging, config, and test conventions match.

## What it does

An operator messages the flow ("check disk usage on the build box",
"summarise the git status of repo X"). The artifact:

1. routes the message with an LLM (`normaliseInbound` for the address bits,
   then an `AgentConversation` router to pick which check the operator
   wants),
2. runs the chosen tool via `cli.mjs` (one of a fixed, pre-approved set),
3. funnels the captured output to a second `AgentConversation` to
   interpret it,
4. sends the interpretation to the operator and returns a structured
   result.

## Safety is the point

This flow runs local commands. The whole design exists to make it
**impossible for operator text to become a shell command**. Four
properties enforce that, and any flow copied from this one must keep all
four:

1. **Allowlist only.** `bindings.json -> allowedTools` is a fixed map of
   tool name to `{ bin, args, label }`. The LLM router can only choose a
   *name* from this set (the schema enum is built from the keys). The pure
   gate `resolveTool` (in `business-logic.mjs`) rejects any name not on the
   allowlist before execution is even considered. `cli.mjs` refuses again at
   the execution leaf as defence in depth.
2. **No shell.** `cli.mjs` uses `execFile`, never `exec`, and never
   `shell: true`. `execFile` takes a binary plus an argument array and does
   not spawn a shell, so there is no string for the OS to re-parse for `;`,
   `|`, `$(...)`, backticks, `&&`, or redirection.
3. **Fixed args.** The argument array comes verbatim from the allowlist
   entry. Nothing derived from the operator's text is appended, templated,
   or interpolated into it. The operator's text is only ever an LLM prompt.
4. **Bounded.** Every run has a timeout and an output cap, so a slow or
   chatty tool cannot hang or flood the flow.

The dangerous step (execution) therefore only ever sees a vetted allowlist
entry. A request for anything else is refused with a polite note, and the
refused-command scenario in `scenarios.test.mjs` proves no execution
happened.

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Orchestration only: the wake-loop, route via the LLM, run the tool, interpret, notify. Thin. |
| `business-logic.mjs` | **Pure** rules: the allowlist gate (`resolveTool`), the router enum (`allowedToolNames`), empty-output detection, and prompt/message shaping. No `rt`, no IO, no `child_process`. |
| `cli.mjs` | The **one** place that runs a child process. `execFile` with the allowlisted bin+args, test-mode fixtures, output cap, timeout. The CLI analogue of `approval-request`'s `accounting-api.mjs`. |
| `business-logic.test.mjs` | Unit tests for the pure rules, including that an unknown or disallowed tool is rejected by the pure mapper. |
| `scenarios.test.mjs` | The behavioural contract `flow_build` runs as a gate. Drives the real artifact and asserts a refused command does not execute. |
| `manifest.json` | The build manifest: trigger subscriptions, `smokeRuns`. |
| `bindings.json` / `.smoke.json` / `.schema.json` | Operator-tunable config. **The allowlist lives here**, so an operator can permit a new check without a code change. A run of an accepted build reads that build's own copy, so an edit takes effect once a new build is accepted. |

## The patterns to copy

1. **Routing is interpretation.** The first move is `normaliseInbound`
   (address bits) then an `AgentConversation` ask that returns which
   allowlisted tool the operator wants, or `none`. Never a regex on the
   text.
2. **Separation.** Orchestration, pure rules, and command execution are
   three files. The artifact stays a thin wake-loop.
3. **Allowlist as config.** Permitted tools are data in `bindings.json`,
   not code. Code only ever reads the keys (router) or the chosen entry's
   bin+args (execution).
4. **Idempotency.** The tool run and the operator notify are guarded by a
   `useState` ledger, so a duplicate wake cannot re-run a command or
   double-notify.
5. **Two LLM uses, one purpose each.** The router decides *what* to run;
   the interpreter explains *what came back*. Neither sees the other's job.
6. **Graceful empties.** A tool that produced no output is reported plainly,
   with no LLM round-trip.
7. **Test mode.** The primitives dry-run automatically; `isTestMode()` in
   `cli.mjs` guards the real `execFile` and returns deterministic fixtures.

## Running the tests

The artifact imports `flowdown-runtime` as a bare specifier (the compile
worker symlinks it into the flow's `node_modules`; a test junction at
`examples/node_modules/flowdown-runtime` is already set up). Run `node`
from inside this directory so the bare specifiers resolve:

```
node business-logic.test.mjs
node scenarios.test.mjs
```

Both must exit 0. `flow_build` runs `scenarios.test.mjs` as a gate and
rejects the build if it fails.
