# Plugin migration status

Job orchestration, flows, contacts, webhooks and most of the shipped content used to live in a separate package under `plugin/`, loaded by the runtime at boot as a plugin with the id `team-orchestration`. It does not any more. The code is runtime code, the content ships as runtime assets, and the loader now refuses that id outright. This page maps where each part went, what still carries the old name, and what to do when you meet a path that no longer exists.

The move is finished. `plugin/src` and the plugin's manifest are gone, and the loader's list of plugins whose failure is fatal (`CRITICAL_PLUGIN_IDS` in `runtime/src/plugins/loader.ts`) is empty: no critical plugin is left to fail. `CORE_SUCCEEDED_PLUGIN_IDS` in `runtime/src/plugins/core-registrations.ts` holds the one retired id, and both the loader's refusal and the hook system's ownership check key on it. A copy of the old plugin found beside a discovery root is skipped with a warning rather than loaded, so a stale bundle cannot double-register the surface.

## Where each part went

| What it was | Where it is now |
|---|---|
| The plugin's `register()` body | `runtime/src/gateway/player-one-registrations/install.ts` |
| One-shot boot side effects | `runtime/src/gateway/player-one-boot.ts` |
| Job orchestration, worker ledger, job RPCs | `runtime/src/jobs/` |
| Flow runtime verbs, dispatcher, asks, contacts, flow tools | `runtime/src/gateway/player-one-registrations/runtime/` |
| Flow triggers, providers, cron scheduler | `runtime/src/gateway/player-one-registrations/` |
| Flow event bus, capabilities, artifact runner | `runtime/src/flowdown/runtime/` |
| Webhook verbs and ingress route | `runtime/src/gateway/player-one-registrations/webhooks/` |
| Session tools and session hooks | `runtime/src/agents/tools/sessions/`, `runtime/src/sessions/` |
| Backup export and import | `runtime/src/backup/` |
| The email channel | `runtime/extensions/email/` |
| Shipped skills and skill data | `runtime/assets/skills/`, `runtime/assets/skill-data/`, `runtime/assets/skills-agent/` |
| Agent template packs | `runtime/assets/templates/packs/` |
| Flow backbones and the flow catalogue | `runtime/assets/flow-backbones/`, `runtime/assets/flow-catalogue/` |
| Job prompt templates | `runtime/assets/jobs/` |
| Release notes | `runtime/assets/version-updates/<year>/` |

`installPlayerOneRegistrations` runs once per process, from `server.impl.ts`, at the position the loader used to call `register()`: after the boot sequence and before the remaining plugins load, so every registration lands before the advertised method list is snapshotted. Each registration maps onto the core path that already carried its family: `registerGatewayMethod` becomes `registerCoreGatewayHandler`, `registerTool` becomes `registerCoreToolFactory`, and the recorded hooks replay as one core installer prepended to the list.

Content is found by `resolvePlayerOneBundledContentDir` in `runtime/src/canon/bundled-content-dir.ts`, which answers `<package root>/assets/<dir>` in a checkout, in the image and on a bare-metal install. The old answers are dead by design: an unconverged deploy leaves husks at the old locations, and a resolver that still found them would read stale content silently.

## The census

`runtime/src/gateway/player-one-registrations/registration-order.json` is the frozen record of the surface: 149 RPC methods, 28 hook registrations across 15 events, one HTTP route (`/webhooks/`, matched by prefix), three services, 31 tool factories with their tool names, and no CLI commands. The methods group by namespace as `flow` (60), `job` (31), `flowdown` (19), `contacts` (16), `backup` (13) and `webhook` (6), plus `platform.versions`, `models.flushCaches`, `provider.test` and `agent.tasks`.

The pin began as a capture of the plugin's own registration order. That capture ran with the plugin SDK seams mocked, so registrars behind a mocked seam were invisible to it; those names were spliced in at their call positions when the pin was frozen. `install.test.ts` runs every module for real and walks the result against the pin name by name and in order, so a registration that moves, vanishes or arrives late fails there first. It is the quickest way to see what the runtime advertises without booting it.

## What still carries the old name

| Name | Where | Why it stays |
|---|---|---|
| `openclaw.plugin.json` | `INHERITED_PLUGIN_MANIFEST_FILENAME`, `runtime/src/canon/plugin-manifest-filename.ts` | One half of the manifest filename pair. The loader reads both and prefers `easy.plugin.json`; extensions inherited from the fork keep the old name, and so does a third-party package that ships it |
| The `openclaw` key in a plugin's `package.json` | `MANIFEST_KEY`, `runtime/src/compat/legacy-names.ts` | Same: it is read from packages the runtime does not own |
| `<workspace>/.1p/extensions` | `runtime/src/plugins/roots.ts`, `WORKSPACE_STATE_DIRNAME` in `runtime/src/canon/paths.ts` | Workspace discovery root, present in existing workspaces |
| `OPENCLAW_*` variables | `runtime/src/canon/env-names.ts` | Aliases mapped onto the `EASY_*` names, including `EASY_EXTENSIONS` and `EASY_BUNDLED_PLUGINS_DIR` |
| `team-orchestration` | the census `services` entry, the image directory `/app/team-orchestration` | The retired id is preserved wherever renaming it would change behaviour |

The one upgrader note on the legacy configuration and environment spellings lives on the [Configuration](../runtime/configuration.md) page.

## Where the plugin directory went

There is no `plugin/` directory. Its TypeScript moved into `runtime/src/` with the flip, its content into `runtime/assets/` with ruling R4, its container pre-flight into `ops/deploy/` beside `start.sh` (shipped to `/app/deploy`, with a guard test stopping it resolving a path outside the runtime package), and the sandbox shell helpers the image copies into `runtime/scripts/`. The four `skills-lanonly` skills, which needed the operator's own local network and which nothing scanned, synced or indexed, went with it by the ruling of 2026-08-31. A pin refuses a tracked file under `plugin/` and refuses a build file that names one.

The retired plugin id outlives the directory in one place on purpose: the retirement scrub in `runtime/src/config/container-bootstrap.ts` still removes `team-orchestration` load paths, entries, installs and allow entries from a tenant's persisted configuration. It acts on config a 171-era volume carries, not on a folder in this repository, so it stays.

One migration seam outlived the move: `player-one/plugin-sdk/player-one-filesystem-migrations`, kept because `ops/deploy/docker-setup.mjs` resolves it by bare specifier at container pre-flight. The rest of the plugin SDK under `runtime/src/plugin-sdk/` is the extension surface, not migration scaffolding: see [Plugin SDK and extensions](../runtime/plugins-and-extensions.md).

## Meeting a stale reference

Comments, skills and documents written during the move still name paths that have gone. Three you are likely to meet: the header of `runtime/src/gateway/player-one-boot.ts` says the `platform.versions` RPC, the guard hooks, the three services and the `registerTool` wrap still run in `plugin/index.ts`, when they are in `install.ts`; the `repo-orientation` dev-skill lists `plugin/index.ts`, `plugin/src/tools/` and `plugin/skills/`; and the root `AGENTS.md` points the canonical skill-writing document at `plugin/skill-data/` and names `plugin/src/types/` as a file a new SDK seam must touch. Several `dev-skills` pages do the same, `build` above all, whose plugin build and its `scp` deploy recipe describe a bundle that stopped existing at the flip. None of them is load-bearing, all of them are a documentation sweep of their own, and each one is a path that no longer resolves.

Fix them where you find them, in the same change as the work that surfaced them. For content, the destination is `runtime/assets/<dir>`. For a registration, the census names the owner. For a module, search `runtime/src/` for the exported symbol rather than the old path, since files were split as they moved and one plugin module often became several.

## Related

- [Repository layout](../architecture/repository.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Configuration](../runtime/configuration.md)
- [Skills mechanism](../runtime/skills.md)
- [Jobs and orchestration](../subsystems/jobs.md)
- [Flowdown overview](../flowdown/README.md)
- [Scheduling and webhooks](../subsystems/scheduling.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Conventions and contributing](contributing.md)
