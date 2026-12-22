# One `maxOutput` was three different limits (Sidekick `exec host=node`)

Date: 2026-09-06. Lane work on an internal plan item 4.

## What was wrong

The first cut of `exec host=node` sent the model's `maxOutput` to the Sidekick
companion as `maxOutputBytes`, the cap the computer applies to the run itself.
So asking to see less made the computer **discard** the rest at the source. The
result then told the model to page it with `process log`, and there was nothing
left to page: the bytes never crossed the wire and no longer existed anywhere.
The tool reported truthfully about a run that had already lost the output.

## The shape that replaces it

Three numbers, named separately, in `runtime/src/agents/bash-tools.exec-node-output.ts`:

- **wire clamp** — what the computer caps the run at. 5,000,000 bytes unless the
  model explicitly asked for less, so the gateway holds the whole run.
- **shown budget** — what goes into the tool result. 20,000 characters of
  combined stdout and stderr by default. stderr is guaranteed up to half of it:
  a chatty stdout must not push out the one line that explains the failure.
- **retention budget** — what stays pageable in the process registry, and for
  how long. The whole run, 30 minutes.

Config: `tools.exec.nodeOutput.{defaultOutputChars, retainOutputMs,
retainOutputBytesPerSession}` (`tools.exec.node` was already taken by the node
binding, and it is a string), env `PLAYER_ONE_NODE_OUTPUT_CHARS`,
`PLAYER_ONE_NODE_RETAIN_MS`, `PLAYER_ONE_NODE_RETAIN_CHARS`.

## Two things worth carrying forward

**Head, not tail, when a result already showed the head.** The process registry
kept the *last* `maxOutputChars` of a session, which is right for a local
command that streams forever. For a node run the result shows the first N
characters and the marker says "page the rest", so a tail-keeping registry pages
a different output than the one the result described. `ProcessSession.retainHead`
now selects, and defaults to the old behaviour.

**A swept id is a real id.** `process log` on an expired session answered "No
session found", which reads as "you invented that id" and invites a re-run of a
command that already succeeded on the user's own machine. The registry now keeps
a bounded tombstone (id, status, exit code, retention — never the output) so the
answer is "its output is no longer retained, output is kept for 30 min".

The general rule: when a limit is passed to a component that enforces it
destructively, it stops being a display preference. Name the enforcement point
in the parameter, or split the parameter.

## Related

- an internal note — why retention has a
  ceiling at all on this instance.
- an internal note — inlining multi-megabyte payloads per tool call
  is what evicted the gateway before; the node result's `details.aggregated` now
  carries only what was shown.
