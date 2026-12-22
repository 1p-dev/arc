# Provider credentials: env path vs store path, and the MIGRATE button

Context: a chain of provider-setup bugs on dev-host/k8s traced back to two parallel ways a
provider credential can live, with very different behaviour.

## The two paths
- **Legacy env path**: the key is written into `openclaw.json` `env.vars.<VAR>` via
  `config.patch`. Used by the UI add cards that carry an `envVar:` field (openai-api,
  anthropic-api, google-api, xai-api, openrouter). Two problems: changing `env.vars`
  forces a full gateway restart (the reload plan has no `env` rule, so it defaults to
  restart), and the UI cannot remove an env var (disconnect only touches providers.db /
  auth-profiles), so the provider is effectively unmanageable from Settings.
- **Modern store path**: `providers.connect` writes the key to **auth-profiles**
  (`<provider>:<label>`) and the connection to **providers.db**; base URL / api /
  discovery come from `KNOWN_PROVIDERS`. Hot (no restart), removable via
  `providers.delete`. This is what zai/fal/cloud-ollama already used.

Dispatch resolves auth-profiles BEFORE env (`model-auth.ts`), so once a key is in the
store the lingering env copy is an inert fallback.

## What shipped (dev-host, 2026-06-25)
1. **Detection** (`plugin/src/onboard-auth.ts`): `checkOnboardStatus` now tags each
   env-backed provider row with `envSource` ("config" = removable from openclaw.json,
   "process" = baked container/systemd env that config cannot remove), `canonicalProvider`
   (e.g. GEMINI_API_KEY -> "google"), and `migratable`. The env scan is driven off a
   canonical env-var map; XAI_API_KEY was previously missing and is now covered.
   `migratable` is true only when a real env VALUE is present AND no auth-profile exists
   yet (the keyless-curated guard that prevents the "deleted ChatGPT and it came back"
   regression).
2. **`providers.migrateFromEnv` RPC** (plugin gateway method, registered in
   `plugin/src/rpc/onboard.ts`, operator.write like the other onboard.* credential
   methods): reads the live key from `process.env`, reuses the gateway `providers.connect`
   over loopback (auth-profiles + providers.db), then best-effort removes the `env.vars`
   key via the plugin's locked `mutateConfigFile`. Idempotent: skips the connect if a
   profile already exists, never overwrites it.
3. **UI MIGRATE button** (`ProvidersSection.tsx`): env-backed cards render grayed with a
   "Migrate" button and a "Legacy env key" hint; a post-migrate dedupe suppresses the env
   row once a profile exists, so a migrated provider shows one store-backed card.
4. **Add cards moved to the store path** (`ProviderSetupScreen.tsx`): openai-api /
   anthropic-api / google-api / xai-api / openrouter now carry
   `connect: { type, providerId, label? }`, so a freshly added key goes straight to the
   store (no env, no restart, no later migrate). `connect.providerId` carries the
   canonical id (card id "openai-api" maps to provider "openai"). **Anthropic and xAI use
   `label: "api-key"`** so adding an API key creates `<provider>:api-key` and does NOT
   clobber a same-provider subscription's `:default` OAuth profile.

Related: an internal note, an internal note.
