# Migrations

One-time conversions of existing tenant state live here and nowhere else, under one runner, with one marker table.

Before this directory existed, markers lived in four places (the orchestration store's `meta` table, `player_one_meta`, marker files under the state directory's migrations folder, and the vault's own marker), and boot-time one-offs were spread across the runtime and the plugin. That is what this convention ends: a migration is a file here, listed in `registry.ts`, run by `index.ts`, marked in `player_one_meta`.

## The convention

**One file per migration, named `YYYY-MM-DD-<slug>.ts`.** The date is the day it was written, and it is also the ordering: the runner sorts by `id`, so the array order in `registry.ts` is not a contract and a merge that reorders it changes nothing.

**Each file exports one `PlayerOneMigration`: `{ id, introducedIn, kind, run, verify }`.** `id` is the file name without its extension. `introducedIn` is the release that first shipped it. `kind` is `boot-once`, `lazy` or `schema`. `run` converts the tenant. `verify` answers "has this tenant fully run it" from the DATA, never from the marker, which is what lets a fresh install be marked without running and lets an unconvertible remainder be reported instead of rescanned forever.

**`retireAfter` is `introducedIn` plus two releases**, derived by `playerOneMigrationRetireAfter` rather than written by hand, so it cannot drift from the version beside it. Deleting a retired migration is an ordinary change once the fleet floor is past that release: remove the file, its entry in `registry.ts`, its test, and its line in the parity test's allowlist. Nothing else.

**One runner, in the runtime process only, at startup before hooks, RPCs and tools.** `runPlayerOneMigrations()` refuses to do anything when the process owns no runtime lifecycle (`isGatewayProcess()`, fail-closed) and returns before it so much as opens the database. It is wired into runtime startup immediately before plugins load, which is the point the chat-catalogue v2 migration already relied on: migrations finish while the single JavaScript thread still holds them, so no handler, tool or RPC can observe half-converted state.

**Markers go in one table, `player_one_meta`, keyed `player_one_migration:<id>`, written in the same transaction as the migration's last step.** The runner opens `BEGIN IMMEDIATE`, calls `run`, writes the marker, and commits. A migration must not commit, roll back or open a nested transaction of its own. There is therefore no window where the work is committed and the marker is not, or the reverse: a throw rolls both back and the next boot starts from the state this one started from.

**A one-time check that runs after startup marks itself through `markOneTimeChecksDone`.** It converts nothing and waits for something asynchronous, such as delivering an Inbox entry, so it can't be a migration. It uses keys of its own, without the `player_one_migration:` prefix. `gateway/payer-upgrade-notice/start.ts` is the first.

**Asynchronous work goes in an optional `prepare`, never in `run`.** A step that cannot be synchronous (an image re-encode, a promise-only file read) is `prepare`, which `preparePlayerOneMigrations()` awaits at boot immediately before the runner, only while the migration has no marker. It runs outside the transaction and should only read and compute; its answer reaches `run` and `verify` as `context.prepared`, and a migration with a `prepare` treats a missing answer as "not ready" (throw from `run`, false from `verify`), so a boot that could not prepare defers to the next one. `2026-09-23-operator-card-from-branding.ts` is the first.

**A step that must wait is a `deferral`, never a throw.** An optional `deferral(context)` answers why the migration cannot run yet, or undefined when it can. The runner asks it after `verify` (so a tenant already in the target shape is marked at once) and before `run`; a reason means nothing runs, no marker is written, one info line is logged and the outcome is `deferred`, and the next boot asks again. A throw would be logged as a failure on every boot for as long as the wait lasts. `2026-09-24-branding-operator-fields-cleanup.ts` is the first: it waits until the operator card move's marker is fourteen days old, so a rollback in that window still finds the old Branding fields. It reads that marker through `marker-key.ts`, never through the runner, which imports the registry.

**Every step of a migration is idempotent on its own**, because a step that throws leaves the next boot to run the whole migration again from the beginning.

**A failed migration degrades one conversion, never the boot.** The runner catches, rolls back, logs, and carries on to the next one. A runtime that throws on the way up takes the entire machine away from its owner.

**The plugin never gets a migration again.** New migrations are runtime code (the migration programme's rule 2). Marker files under the state directory's migrations folder are not created any more; the ones that remain belong to code that is being deleted, not to a pattern to copy.

**A migration that renames tenant-visible state leaves a symlink or an alias at the old name for one release.** The previous image is still a rollback candidate, and it has to boot on the state this migration left behind.

## No literal paths, ever

**Instance filesystems differ.** A bare-metal box and a Kubernetes tenant do not put the state directory, the config home or the workspaces in the same place, and they coincide only on bare metal — so a path that works on a developer box proves nothing about a tenant. This is the migration programme's database rule (IMPORTANT.md rule 4) and the repository's standing guard, and it has already cost real write attempts against files no running process reads.

So, in a migration's `run` and `verify`:

- **Reach `player_one_meta` and every other table through the existing `player-one-db` module**, never by opening a database file yourself. The runner hands `run` and `verify` the connection; use it.
- **Resolve every filesystem path through the centralized helpers** — the runtime's state-directory resolver and the equivalent config-home helpers. Never `os.homedir()`, never a hardcoded state or config directory, never a path assembled from an environment variable you read yourself.
- **A path from another service is not yours to stat.** The same directory has different names to different services; translate it, or ask that service.

## Adding one

Write the file, export the migration, add it to `registry.ts`, and write its test beside it.

```ts
// 2026-09-01-example-slug.ts
import type { PlayerOneMigration } from "./types.js";

export const migration: PlayerOneMigration = {
  id: "2026-09-01-example-slug",
  introducedIn: "0.3.180",
  kind: "boot-once",
  run: ({ db, log }) => {
    // Convert. Synchronous, idempotent, no commit of your own, no literal paths.
    log.info("converting …");
  },
  verify: ({ db }) => {
    // Read the data and answer whether the conversion is complete. Never read
    // the marker: the marker is what this answer decides.
    return true;
  },
};
```

Its test asserts what a stranger would need to know: that `run` converts a realistic before-state, that `verify` is false before and true after, and that running it twice changes nothing the second time.

## The allowlist that cannot grow silently

`marker-writers.test.ts` walks `runtime/src` and `plugin/src` and fails when any file outside this runner writes a migration marker — into `player_one_meta`, or as a marker file under the state directory's migrations folder — unless that file is on an allowlist with a reason.

The list is pinned at today's writers so it can only shrink. Adding a marker writer anywhere else fails the test, which is the point: the four marker homes became one, and the way they stay one is that a fifth cannot appear without someone writing down why. The test also fails on a stale entry, so the deletion of a migration removes its line rather than leaving the list describing a world that has moved on.
