---
created: 2026-04-16
updated: 2026-04-17
---

# Provider plugin catalogue hook never fires

2026-04-16 investigation: our workspace plugin could not hook into `models.list` augmentation or `shouldSuppressBuiltInModel` suppression for Anthropic, despite ticking every box the Player One source seemed to require. Root cause was never pinned; the pragmatic fix is to patch an earlier fork instead.

## Architecture recap

`models.list` is a static catalogue assembled at runtime:

1. `loadModelCatalog` (`runtime/src/agents/model-catalog.ts`) pulls pi-ai's bundled `ModelRegistry` for known providers and runs `shouldSuppressBuiltInModel(provider, id)` per row.
2. `augmentModelCatalogWithProviderPlugins` appends supplemental rows:
   - `augmentBundledProviderCatalog` (unconditional, runs first).
   - Then iterates non-bundled plugins with `augmentModelCatalog` hooks.
3. `resolveProviderPluginsForCatalogHooks` filters to **non-bundled plugins whose manifest declares `providers: [...]` and are enabled**.

The bundled Anthropic extension (`runtime/extensions/anthropic/index.ts`) hardcodes accepted prefixes (`claude-opus-4-6`, etc.). Unknown IDs fail at `resolveDynamicModel` before inference runs, so any "add a new Anthropic model" story has to pass both the catalogue stage and the forward-compat model matcher.

## What we tried

Owning the catalogue from the workspace plugin:

- `plugin/src/anthropic-catalog.ts` with curated list + OAuth `/v1/models` fetch + 6h cache.
- `api.registerProvider({ id: "anthropic", augmentModelCatalog, suppressBuiltInModel })` in `plugin/index.ts`.
- `providers: ["anthropic"]` in `plugin/openclaw.plugin.json`.
- `plugins.entries.team-orchestration.enabled: true` on every install.
- `plugins.allow: ["team-orchestration", ...]` entry to silence the security warning and make the trust boundary explicit.

## What happened

**Hook never fired.** Tracer logs showed `registering provider hook` at boot, then silence. The probe test (`tests/smoke/probe-models-list.test.ts`) confirmed 23 Anthropic rows staying in `models.list` with no augment/suppress activity from our plugin.

`resolveCatalogHookProviderPluginIds` / the manifest-registry lookup is opaque. Plausible causes, not confirmed:

- Manifest scan doesn't cover plugins loaded from `~/.openclaw/extensions/` (our deploy path) vs. bundled `runtime/extensions/`.
- Catalogue cached on early boot warm-up before the plugin's `registerProvider` ran.
- Some other undocumented filter inside `resolveProviderPluginsForCatalogHooks` that silently drops the plugin.

## Working fix: patch the fork

Two choke-points in `runtime/src/plugins/provider-catalog-metadata.ts` run **before** the non-bundled plugin hook iteration and therefore intercept everything unconditionally:

- `resolveBundledProviderBuiltInModelSuppression` -- called from `resolveProviderBuiltInModelSuppression` at `provider-runtime.ts:375`, applies to every `shouldSuppressBuiltInModel` call (catalogue load AND model-resolution time).
- `augmentBundledProviderCatalog` -- called unconditionally at `provider-runtime.ts:395` before the non-bundled loop, so emitted rows land in the final catalogue regardless of plugin filtering.

See an internal note for the actual patch and `concepts/workflows/runtime-fork.md` for the runtime fork workflow.

## Left in place (inert)

`plugin/src/anthropic-catalog.ts` and the `registerProvider` call in `plugin/index.ts` stayed in the codebase as dead code -- the hooks never fire so they're not harmful, and the investigation is worth preserving until someone figures out the manifest-registry path. Either delete or make it work later.

## Debug helper

`tests/smoke/probe-models-list.test.ts` (vitest) dumps the live Anthropic catalogue from dev-host. Uses pre-paired device identity from `tests/.test-device.json`. CLI shared-token auth has `operator.read` cleared, so this is the only reliable harness for server-side `models.list` verification.

## History

- 2026-04-16: documented after pivoting to fork-level patch
