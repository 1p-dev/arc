---
created: 2026-10-19
updated: 2026-10-19
---

# Config write transaction: background writers, lost updates and write cost

Every live write to `1p.json` crosses one transaction (`runtime/src/config/io.ts`, `runtime/src/config/mutate.ts`). A handler that can run while any other writer runs uses `mutateConfigFile`, which reads the fresh file under the config lock. The older optimistic shape fails in two ways, so new code does not use it. The path, backup and lease rules are in an internal note; this node records what goes wrong between writers and how the current writers avoid it.

## The two shapes and what the optimistic one loses

- **Optimistic:** read a baseline with `readConfigFileSnapshotForWrite` outside the lock, derive a candidate, then `writeConfigFile(candidate, baseline.writeOptions)`. The lock is taken only inside the write, and the source compare-and-swap (`assertConfigSourceUnchanged`, phase "write acquisition") refuses if anything committed since the baseline read.
- **Failure one, a visible refusal.** The refusal is `ConfigWriteConflictError` ("Config changed during write acquisition; reload the config and retry", `CONFIG_WRITE_CONFLICT`). A module with no conflict handling answers the raw text as `UNAVAILABLE`. A2A pairing (`a2a.pair.claim`) failed this way twice in the release battery on 2026-10-02 because the boot's skills-sync write landed between its baseline read and its write. Removing an import was worse: it revoked the grant and dropped the mapping before the write, so a refused write left a roster entry with nothing behind it and a retry answered `not_imported`.
- **Failure two, a silent revert.** Since the runtime snapshot refresh moved after the lock is released (#879), `loadConfig()` can return the old snapshot for seconds at boot while the file is already new. A handler that reads its baseline fresh but derives the candidate from `loadConfig()` passes the compare-and-swap, and the merge in `writeConfigFile` reverts the other writer's change and answers ok. Reading `loadConfig()` before the baseline is the same mistake in the other order (the #664 comment in `skills.update`: it turns the compare-and-swap off).
- **`mutateConfigFile`:** the mutator receives the fresh config under the lock, so no cooperating writer can land between read and write. A lost compare-and-swap inside it can only come from a writer outside the lock (a hand edit, an older tool, a migration writing an agent file directly). It re-runs the mutator on a fresh read, up to `CONFIG_MUTATION_ATTEMPTS` (4): the first re-run at once, later ones after a jittered 25 to 75 ms times the attempt number, each logged. It refuses without re-running when the other writer changed the same path or one inside the other (`collectChangedPaths`, exported from `io.ts`), because a re-run would put this value over theirs. `persisted` errors are never retried.

## Rules for a writer

- Use `mutateConfigFile`. Answer cheap refusals (reserved id, not found) from `loadConfig()` first so the common refusal takes no lock, and ask again on the fresh config inside the mutator.
- A mutator that needs a refusal of its own (not found, invalid after the edit, denied) records it in a variable and returns `SKIP_WRITE`. It is re-run on every retry, so it resets that variable first.
- Do not wrap a second retry loop around it: `mutateConfigFile` already re-reads for every writer and a handler loop multiplies the attempts. `agents.create`'s own bounded re-derive loop was deleted for this reason.
- A conflict the transaction could not absorb is answered, not thrown: chat commands say "Config not changed: another process was writing the config at the same time. Try again shortly." and `/mcp` returns `{ ok: false }`. The RPC wording is `CONFIG_WRITE_CONFLICT_MESSAGE` in `runtime/src/gateway/server-methods/config-write-conflict.ts`.
- `mutateConfigFile` creates a config that does not exist yet (the CLI on a fresh home). Only a missing file: an empty or unparseable one still fails, because writing a mutation of nothing over it would replace what boot recovery restores from the backups.
- Name the writer. `config-writer-boundary.test.ts` reads the label off each `mutateConfigFile` call's own options literal, so a helper that passes its options object through fails "names the writer on every central config mutation". Its central-writer pin accepts `writeConfigFile` or `mutateConfigFile` in `agents.ts`.

## Who writes now

Since v0.3.285 and v0.3.286 these are all mutators: A2A pairing registration, its rollback, the rename on refresh and the removal (`runtime/src/a2a/pairing/register-imported.ts`, `remove-imported.ts`); `agents.create`, `agents.update` and `agents.delete` (`runtime/src/gateway/server-methods/agents.ts`, through `mutateAgentConfigOrRespond`); `skills.update`; `/config set|unset`, `/allowlist`, `/plugins enable|disable` and `/plugins install` (`runtime/src/cli/plugins-install-live.ts`, its own module because `plugins-cli-test-helpers.ts` mocks `config/paths.js` with a closed factory and any new import from the persist module fails the CLI suites at load); `/mcp` through `runtime/src/config/mcp-config.ts`, shared with the `mcp` CLI; and the legacy DM link sweep (additions are worked out from the boot's config and filtered against the fresh delivery bindings inside the mutation). The A2A mutators fill `agentFileReviveIds` inside the mutator, because `mutateConfigFile` reads that array after the mutator runs.

Still on the optimistic shape at the 2026-10-03 survey, not re-verified since: the Fold credential migration (`runtime/src/knowledge/fold-endpoint-credentials.ts`, writes only when a token moves to the vault), and core agent provisioning (`runtime/src/agents/registry/provision.ts`), which reads unlocked and copies `tools` and `identity` onto the fresh config inside the lock, so an `agents.update` landing in between could be reverted on a boot that needed a repair.

Background writers of a running gateway, for orientation: boot sweeps and migrations, skills-sync (also on `skills_refresh`, forge commit and agent create), the model catalogue refresher every 30 minutes (`catalog/model-routing-check.ts`), startup-auth persist retries at 5, 15, 30 and 60 seconds after a failed write, the browser control token on sidecar start, and phone-control's 15 second expiry tick. All of them skip when they have nothing to change, and the root file is never rewritten when its bytes are unchanged. `gateway.restart` always writes `env.vars.PLAYER_ONE_RESTART_AT` on purpose, since an env change is what forces the restart. Plugin enable and disable do not react to a toggle by writing config.

Skills-sync is the writer that most often collides with a request, because it runs fire-and-forget after the gateway starts serving and `waitForProvisionedAgent` waits for the `general` agent, not for the boot writers. What it may write is policy: see [unified skills management](../decisions/unified-skills-management.md).

## What a config write costs

- On a busy install each write ran secrets preparation twice, once in the write's runtime refresh and once in the watcher's reload (`prepareSecretsRuntimeSnapshot`), and each ran as one event-loop block (about 330 ms and 570 ms on the dev host, roughly 40 agent auth stores). The cause was the vault: one resolve per provider item per agent store, each decrypting and writing a synchronous audit row. One preparation now resolves each vault item once per consumer (a memo keyed by consumer and ref per resolver context, `runtime/src/secrets/runtime.ts`); each consumer still resolves separately and every preparation resolves again. Measured on a real file-backed vault shaped like the dev host: 1,150 to 1,390 ms and 275 audit rows before, 46 to 57 ms and 9 rows after. See an internal note.
- Config io reads the file with `JSON.parse` first and JSON5 only when it is not plain JSON (`parseJsonWithJson5Fallback`). A `config.get`, the `config.patch` after it and the watcher's reload read and parse the file ten times. Locally, `config.patch` went from 213 to 255 ms down to 141 to 166 ms.
- Left alone: the remaining reload CPU (zod validation with plugin manifest discovery, agent-file composition, structured clones, plugin registry re-activation that logs `hook runner initialized` twice per `config.patch`), each 15 to 40 ms with no safe one-line cut.
- An awaited chain of already-resolved promises does not yield to timers, so a whole preparation is one block however many awaits it has. See [gateway readiness and event-loop safety](../workflows/gateway-readiness-and-event-loop-safety.md).

## Measuring a config write

Measure on a local copy, never by profiling a live instance. `debug.profile.start` followed by a refused call once left an inspector session running in a live gateway and a second start replaced the only reference to it; a second start now answers `profile_already_running`, and a probe that starts the profiler stops it in a `finally`.

Build the fixture from a redacted `config.get` plus a tar of `agents/*/agent.json` (no secrets in them). Replace the `__PLAYER_ONE_REDACTED__` sentinels (`config.patch` refuses them as data), give `secrets.providers.*` a real file provider and drop `plugins.load.paths`. Under tsx the console-settings fallback (`src/logging/console.ts`) loads a second, snapshot-less copy of the config module and reads the whole config from disk on every log line, which shows as a fake `loadConfig` hot spot; call `setConsoleConfigLoaderForTests(() => undefined)` in the bench.

## Config io logging and the agents CLI

`configLogger` in `runtime/src/config/io.ts` is the default logger, subsystem `config/io`. It is not `config`: the console strips a message prefix that repeats the tag, and `Config overwrite:` is grepped. Notices are one line each (`Config warnings (N): path: message; ...`). Tests that read a subsystem logger's console output need `PLAYER_ONE_TEST_CONSOLE=1`.

The agents CLI (`list`, `bind`, `unbind`, `bindings`, `delete`, `add`) looks agents up through `withRegisteredAgents()` (`runtime/src/commands/agents.config.ts`), the same `composeAgentsListFromFiles` view the runtime uses. A files-only config has no `agents.list` (agents live in `agents/<id>/agent.json`), so reading `agents.list` directly sees nothing. Writes still start from the file's own config.

## Tests that pin it

- `runtime/src/a2a/pairing/import-config-race.test.ts` starts a skills-sync-shaped writer the first time a write baseline is read, not awaited; the lock queue position is taken synchronously, so the order is fixed without sleeps.
- `runtime/src/config/mutate.test.ts`, "mutateConfigFile after a lost compare-and-swap": re-applies after an edit to another key, refuses when the edit changed the same key, stops after `CONFIG_MUTATION_ATTEMPTS`.
- `runtime/src/gateway/server-methods/config-writers.stale-runtime-snapshot.test.ts` holds a background writer's runtime refresh open (commit on disk, `loadConfig()` still the old config), runs the RPC, waits on state with `vi.waitFor` and then releases. `skills.update`, `agents.create`, `agents.update` and `agents.delete` each erased the other writer's `tools.deny` before the move.
- Tests that pinned the old mechanics were rewritten: `agents.update-concurrent-edit.test.ts` (an edit before the locked read is kept; an edit to another agent in the write window is re-read and both land; an edit to the same agent is refused `UNAVAILABLE` and theirs stands), `agents.transaction.test.ts`, `skills.update-write-baseline.test.ts`. The baseline hook is `vi.spyOn(io, …)`, because `mutate.ts` imports `io.js` directly. Handler tests mock `mutate.js` to run the mutator once on the existing fixture, so they stay tests of the handler.
- A `logging.level` fixture of `"debug-overtaken"` never failed validation while the write was refused, and does once the write lands.
- A local search for the tests that cover a changed file by its handler's name misses pins such as `config-writer-boundary.test.ts` and `commands-plugins.toggle.test.ts`; the CI battery found both.

Evidence: an internal note. Related: [state dir versus homedir](../problems/state-dir-vs-homedir.md), [config-safety skill](../../../dev-skills/config-safety/SKILL.md).
