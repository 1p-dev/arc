# Config-* skill staleness audit: model / provider / auth migrations

Audited all 18 `plugin/skill-data/config-*` skills for drift against the two big
mid-June architecture changes. Found the model/provider/auth ones stale and
retargeted them (redirect + trim). The skills are already fixed in this commit;
this note records the finding and the heuristic for the next audit.

## The heuristic (first principles)

A config skill is stale **iff the code migrated its key or moved its store** --
NOT merely because a newer skill exists, and NOT just because its git date is old.
Apply it per-key, not per-skill: in the same skill some keys move and some stay.

- `migrateLegacyRoutingIntoStore` (`runtime/src/agents/routing/migrate.ts`)
  migrates ONLY the `model` chain: `agents.defaults.model` and
  `agents.list[].model`. After migration those keys are "deprecated and unread".
- It does NOT touch `agents.defaults.imageModel` / `imageGenerationModel` /
  `pdfModel`, `compaction.model`, `heartbeat.model`, or
  `channels.modelByChannel`. The boot rewriter
  (`plugin/src/model-routing-check.ts`) still keeps those config pins fresh, so
  they remain live config, not migrated. Don't blanket-deprecate them.

## What was stale and how it was retargeted

- **config-agents** -- the "Model selection" block and the model-change recipes
  taught the migrated `agents.*.model` keys. Retargeted to the `routing` tool.
  Kept `imageModel`/`pdfModel` (still live), `compaction.model`,
  `heartbeat.model`.
- **config-models** -- taught `site_admin` provider/model/apiKey writes. Provider
  CONNECTION now lives in `providers.db` (overlaid into `models.providers` with
  `models: []`); curated models are baked into the gateway build; custom models
  are live-discovered; keys live in auth-profiles. Retargeted to the `providers`
  tool. KEPT the `api`-enum / strict-schema / #63 / `compat` safety content -- it
  still governs the overlay and inline custom-provider blocks.
- **config-secrets** -- examples used `models.providers.*.apiKey`. Provider keys
  are no longer config SecretRefs; re-based examples onto `channels.discord.token`.
  SecretRef mechanism stays valid for all OTHER secrets (channel tokens, gateway
  token, plugin keys, Gmail push, TTS keys).
- **config-auth** -- taught `site_admin` writes of `auth.profiles` / `auth.order`.
  Profiles + account failover order live in the auth-profiles store
  (`auth-profiles.json`); managed by `providers connect` / `providers set_order`.
  Cooldowns are auth-profiles `usageStats`, not config. `auth.cooldowns.*` tuning
  may still be config -- verify before writing.
- **config-channels** -- `channels.modelByChannel` flagged as a legacy per-channel
  override; prefer a `routing` rule with a `channel` condition.
- **player-one-models-auth** (adjacent, not config-*) -- fixed the stale "name an
  environment variable and point the model config at it" auth path.

## Where each concern is routed NOW (the canonical homes)

- Model selection (default chain, per-agent, per-surface, per-channel, per-task)
  -> `routing` tool / `routing.db` -> skills `config-routing`, `ui-models`.
- Provider connection + API keys + account failover order -> `providers` tool
  (`available` / `connect` / `disconnect` / `discover` / `set_order`) ->
  `providers.db` + `auth-profiles.json` -> skills `ui-providers`,
  `heal-models-providers`.
- Provider order (which brand is the implicit default) -> `routing`
  `set_provider_order` (a DIFFERENT store from account order).
- Generic (non-provider) secrets -> SecretRef / `secrets.*` -> `config-secrets`.

## Untouched (verified unaffected)

`config-routing` is the canonical post-migration skill (no change). The other 11
config skills (gateway, tools, bindings, hooks, browser, logging-diag, misc,
session-commands, memory-mcp-acp, plugins, skills) are unaffected by these
migrations. Nothing was deleted -- every skill still describes a schema section
that physically exists; the migrations added overlays/migrations, they did not
remove the keys.

## Source of truth read for this audit

an internal note,
an internal note, an internal plan,
an internal note, `runtime/src/agents/routing/migrate.ts`,
`plugin/src/model-routing-check.ts`, `plugin/skill-data/ui-providers/SKILL.md`,
`plugin/skill-data/heal-models-providers/SKILL.md`. `site_admin`
(`plugin/src/tools/site-admin.ts`) is still the sanctioned config writer -- the
write MECHANISM was never the stale part, only the model/provider/auth content.

Related: an internal note an internal note
