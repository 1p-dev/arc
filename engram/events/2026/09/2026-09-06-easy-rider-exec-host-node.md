# Sidekick: the gateway side of Full access exec (2026-09-06)

Gateway items 1 to 5 of an internal plan, built by a lane agent against the "Wire contract" section while the companion half was built to the same document in the Sidekick repository. Nothing committed or deployed; the operator reviews and commits.

## What an agent can now do

`exec { host: "node", command: "..." }` against a node that advertises `commands: ["shell.run","shell.close"]` runs the command in a shell that lives across calls on that computer. The command travels as text, not an argv plan: there is no `system.run.prepare` step on this path. `vault:{id}` references resolve on the gateway and travel with the command as `secrets`, and the values are scrubbed out of the returned output. The result names the computer, the shell, both streams, the exit code, whether it timed out, the shell session's state, which references were substituted and how many values were scrubbed.

## What changed

- `runtime/src/agents/bash-tools.exec-node-select.ts` (new): which computer an unqualified `host=node` call runs on. A Sidekick computer is preferred over a headless node host, and two of either is an error naming both by display name and id, replacing the silent first-in-list pick in `pickDefaultNode`.
- `runtime/src/agents/bash-tools.exec-host-node-shell.ts` (new), with `-contract`, `-result` and `-vault` siblings: the `shell.run` path. `bash-tools.exec-host-node.ts` now selects the node and hands a Sidekick one over; its `system.run` path is otherwise untouched and pinned by `bash-tools.exec-host-node.system-run.test.ts`.
- `runtime/src/vault/exact-scrub.ts` (new): exact-match scrubbing to `[REDACTED]`, longest value first, with a streaming form that holds back a chunk tail so a value split across two chunks is still caught. Same rules as `services/vault/internal/redact/writer.go`, which is what does this job for a local command; there was no TypeScript equivalent.
- `runtime/src/vault/exec-use.ts`: new `prepareVaultExecReferenceSecrets`, registered as a fifth bridge. It shares the grant gate with the launcher path (extracted as `resolveVaultCommandUseBindings`) and differs only in resolving the material through `openUseSession` + `authorizeUseSession` instead of registering the session with the broker. Sessions stay open until the run settles and are closed through the existing `releaseVaultExecUse`.
- `runtime/src/vault/agent-exec-use.ts`: `findVaultReferenceTokens` (the literal text as well as the item id) and the `referenceSecrets` bridge.
- `runtime/src/infra/node-shell-runs.ts` (new) plus two cases in `runtime/src/gateway/server-node-events.ts`: `shell.output` and `shell.exit` reach the exec tool through a `resolveGlobalSingleton` map keyed by run id. There is no node-event bus in this runtime -- `handleNodeEvent` is a hardcoded switch -- so this is the seam rather than a new bus.
- `runtime/src/agents/bash-process-registry.ts` + `bash-tools.process.ts`: `ProcessSession.remoteKill`, so `process kill` and `process remove` work on a run with no pid. Every node run is registered, so `log` and `poll` work too.
- `runtime/src/infra/node-commands.ts` + `runtime/src/gateway/node-command-policy.ts`: `shell.run` and `shell.close` added to the macOS/Windows/Linux allowlists. Without this `node.invoke` refuses them as "command not allowlisted" before the node ever sees them.
- `runtime/src/infra/sidekick-mode.ts` (new): the access mode, read from `caps`. The connect frame is closed to extra fields and there is no node metadata method, so the companion reports `sidekick.mode:<off|observe|control|full-access>` next to `vault.substitute`. The exec path refuses in the companion's own words (`Sidekick on <computer> is in <mode>; shell commands need Full access`) before dispatching or resolving a secret, and node selection passes over a computer that has said it is not in Full access. A computer that reports no mode is still tried, because its own gate is the boundary and answers.
- `sidekick.mode.changed` is handled in `server-node-events.ts` and rewrites the live registry entry's caps through a new `NodeRegistry.updateCaps` and a new optional `updateNodeCaps` on `NodeEventContext`. Without it `node.list` and the exec tool would keep answering with the mode the computer had when it connected.
- Schema and description: the exec tool description gains the host=node sentence; `host`, `node` and `workdir` descriptions updated; `shell` and `maxOutput` added.

## Decisions worth keeping

**Node binding stops at "the only one".** Gateway item 1 asks for the Sidekick node attached to the session's profile. Nothing in the runtime can answer that: no paired-node record (`infra/node-pairing.ts`), paired-device record (`infra/device-pairing.ts`), live node session (`gateway/node-registry.ts`) or bootstrap-token record (`infra/device-bootstrap.ts`) carries a user id, and there is no resolver from a chat session key to a Player One user -- the user record never leaves `gateway/player-one-auth-service.ts` / `player-one-auth-http.ts`. The user id *is* in scope where the bootstrap is minted (`player-one-auth-http.ts`, login and refresh), so persisting it there is the one cheap half; the other half, the requesting user, does not exist yet, so writing only the first half would add a field with no consumer. The selection therefore refuses rather than guesses when two computers qualify, which is the part of the ruling that protects the user.

**The `secrets` map is keyed by the literal reference token.** The contract writes `{"vault:{id}": value}`. A model can also write a reference bare (`vault:<uuid>`), and the companion does a literal replacement, so the key is the exact text found in the command or env value. `vault:{id}` is the normal case and is unchanged.

**References on this path are found by occurrence, not by `player-one-vault`.** `findVaultCommandRefs` only sees references in a command that invokes the launcher. The plan's own example (`curl -H 'Authorization: Bearer vault:{k1}' ...`) has no launcher, so the Sidekick path scans the whole command and every env value. A command that literally invokes `player-one-vault` on a node is still refused, now with a sentence saying to drop the wrapper.

**Only a `SIDEKICK_*` code with `ok: false` is a refusal.** The companion answers `ok: true` whenever a run produced a result document, so exit code 1 is a successful invoke and belongs in the ordinary result text. `ok: false` with `SIDEKICK_MODE_REFUSED`, `SIDEKICK_SHELL_MISMATCH`, `SIDEKICK_CWD_FAILED` or `SIDEKICK_UNKNOWN_COMMAND` means the run never happened, and the message comes back to the model unchanged.

**Kill maps to `shell.close`.** The contract has no per-run kill. `process kill` therefore ends the whole shell session, and the result says so, because the next command then starts in a fresh shell with the working directory reset.

## Contradictions with the plan, for the operator

1. **The truncation marker promises paging that only `start` can deliver.** In `mode: "run"` the companion returns already-truncated output and the contract has no verb for reading the rest, so `process log` can only ever return what came back. The marker is emitted as specified, but for a foreground run the rest genuinely is not on the gateway. Either the contract needs a read-more verb, or the marker for `run` should tell the agent to re-run with a higher `maxOutput` or background it.
2. **Bytes versus characters.** The wire contract counts bytes (`maxOutputBytes`, `totalBytes`) and the exec tool's existing hard cap is 200,000 *characters* (`DEFAULT_MAX_OUTPUT`). `maxOutput` is clamped to that number and sent as bytes, and the process-registry cap for a node run is the same number in characters. For ASCII they agree; for anything else the gateway cap is stricter than the number says.
3. **The prompt's node summary does not exist.** The mode is now readable for it (`readSidekickModeFromCaps`), so the only missing piece is the prompt fragment itself. Item 5's standing per-computer line has nowhere to go: there is no node fragment in the prompt today, only a one-line tool summary in `agents/system-prompt.ts`. Adding one is a prompt-assembly change with its own trap (the four return paths, an internal note), so it was left out rather than improvised.
4. **`docs/technical/reference/tools.md` is generated** by `generate-tools.py` from the registry catalogue, and the exec row quotes `tools/registry/catalog.ts`, which this change does not touch. The row is therefore already correct and was not hand-edited.

## Companion facts this was built against (verified end to end by the Sidekick lane, 2026-09-06)

Defaults: idle timeout 30 min, run timeout 120 s, 200 kB per stream, 5 MB hard clamp. A timed-out command kills the shell session, so the next run reports `session.state: "restarted-crash"`. The gateway sends its own `timeoutMs` (the exec tool's, 1800 s by default), which is far above the companion's default; whether the companion clamps it has not been checked from this side.

## TODO for a later lane

A mode change should also write one typed system entry, keyed per computer with `modelContextLimit: 1`, into sessions that used that node recently (an internal plan). The event handler is in place; the entry is not written.

## Not done

The `sidekick-use` skill (item 6), which the plan says to write against real output once items 1 to 4 have run live.
