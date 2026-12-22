# oc_image "No media-understanding provider registered" — bundled adapters were plugin-gated

**Date:** 2026-07-02 · **Surface:** `oc_image` (and any media-understanding path) on every platform instance · **Status:** fixed in source, pending deploy + live verify

## Symptom

`oc_image` fails on dev-host (and would on any tenant) with:

```
All image models failed (3): google/gemini-3-pro-preview: No media-understanding provider registered for google | openai/gpt-5-mini: ... openai | anthropic/claude-opus-4-5: ... anthropic
```

Chat on the same models works fine.

## Root cause — a v2-model-system layering gap, not a config mistake

1. `buildMediaUnderstandingRegistry` (`runtime/src/media-understanding/provider-registry.ts`) seeded only groq + deepgram statically; every image-capable adapter (google, openai, anthropic, zai, minimax, moonshot, mistral) registered **only via plugin load** (`extensions/<p>/index.ts` → `api.registerMediaUnderstandingProvider`).
2. The platform's boot hook `ensurePlayerOneModelsTrust` (`plugin/src/ensure-player-one-models-trust.ts`) seeds `plugins.allow` from `load.paths` + `entries` — which never contain bundled extensions. Dev-host's allow is `[team-orchestration, whatsapp, telegram, email, player-one-models, acpx]`, so **every bundled provider plugin is disabled** ("not in allowlist"). k8s tenants have the same allow shape (that hook is why it exists, since 2026-05-29).
3. Chat still works because Model System v2 dispatches through the curated catalogue, and the provider-enumeration paths go through `resolvePluginProviders`, which applies `withBundledPluginAllowlistCompat` (force-allows bundled ids). `buildMediaUnderstandingRegistry` called **raw** `loadOpenClawPlugins` — no compat — so the allowlist silently dropped all bundled media adapters. Image **generation** hit the identical gap and was already fixed with a static built-in list (`src/image-generation/bundled-providers.ts`, commit 5ae95420); its header comment even claimed media understanding already worked this way — it didn't.

## Fix

New `runtime/src/media-understanding/bundled-providers.ts` mirroring the image-generation pattern: static `BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS` (anthropic, deepgram, google, groq, minimax + minimax-portal, mistral, moonshot, openai, zai) registered as built-ins first; plugin/active-registry providers still merge on top and override. Regression test in `provider-registry.test.ts` asserts the image-capable set registers with **no** plugin load. Credentials are still resolved at call time, so a provider without keys just falls through the model-fallback chain with a real error.

## Lessons

- **When a capability registry is fed only by plugin registration, the v2 model system starves it** — plugins.allow on platform instances excludes all bundled extensions, and chat working proves nothing about plugin-registered capabilities. Check speech/TTS-style registries for the same gap when adding capability types.
- Diagnostic shortcut: "No media-understanding provider registered for <big-name provider>" ⇒ look at `plugins.allow` in openclaw.json and whether the registry has a bundled built-in list, before suspecting models or credentials.
