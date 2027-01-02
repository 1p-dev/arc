# Plugin SDK and extensions

An extension is a package the runtime discovers at boot, gates against configuration, and hands a registration API to. Messaging channels, model providers, agent tools, background services, HTTP routes, slash commands and lifecycle hooks all arrive this way. The same shape works for a package shipped outside this repository, so extensions are the supported way to add a capability without editing core code.

## What an extension is made of

The shipped extensions live under `runtime/extensions/`, one directory each.

| File | Required | What it carries |
|---|---|---|
| `1p.plugin.json` | yes | The manifest. `id` and `configSchema` are mandatory; `name`, `description`, `version`, `kind`, `channels`, `providers`, `skills`, `uiHints`, `enabledByDefault`, `providerAuthEnvVars`, `providerAuthChoices` and `providerCatalogWithoutAuth` are optional. `providerAuthEnvVars` are the variables sent as a provider's key; a plugin's web search reads none, because it runs on the connection of the provider it names (see [Providers](../operate/providers.md#web-search-connections)). `providerCatalogWithoutAuth: true` says the plugin's provider catalog hook can answer with no credential and no `models.providers` entry (Ollama's local probe); without it, the models.json build loads a bundled provider plugin only when one of its providers has a credential or config. |
| `package.json` | for a packaged extension | The `player-one.extensions` array lists the entry modules. Dependencies used only by the extension belong here, not in the root manifest. |
| `index.ts` | yes | The entry module. It default-exports the object returned by `definePluginEntry({ id, name, description, configSchema?, kind?, register })`. |
| `api.ts` or `runtime-api.ts` | convention | A local barrel that re-exports the SDK subpaths the extension uses, so the rest of the package imports one relative path. |
| `skills/` | optional | Skill directories named in the manifest `skills` array. They feed only the older skill loader, whose prompt block the runtime switches off, so `skills_search`, `skills_load` and force-loading do not see them; an operator extension (below) is the way to ship skills that agents use. |

The manifest filename is a canon fact, owned by `runtime/src/canon/plugin-manifest-filename.ts` and reached from the plugins domain through `runtime/src/plugins/manifest.ts`. The loader reads `1p.plugin.json` and no other name.

The `package.json` key is `player-one` (`MANIFEST_KEY` in `runtime/src/compat/legacy-names.ts`). Where a package lists no entries, discovery falls back to `index.ts`, `index.js`, `index.mjs` or `index.cjs`.

`runtime/extensions/llm-task/` is the whole model in four files: a manifest with a config schema, a `package.json` naming `./index.ts`, an `api.ts` holding `export * from "player-one/plugin-sdk/llm-task"`, and an entry module whose register body is one line.

```ts
export default definePluginEntry({
  id: "llm-task",
  name: "LLM Task",
  description: "Optional tool for structured subtask execution",
  register(api: PlayerOnePluginApi) {
    api.registerTool(createLlmTaskTool(api) as unknown as AnyAgentTool, { optional: true });
  },
});
```

## What the SDK lets an extension register

`register(api)` receives an `PlayerOnePluginApi` (`runtime/src/plugins/types.ts`). Alongside the registration calls it carries `api.config` (the whole configuration), `api.pluginConfig` (this extension's validated `plugins.entries.<id>.config`), `api.logger`, `api.runtime` (in-process helpers for memory, subagents, connections and channels), `api.resolvePath` and `api.registrationMode`.

| Call | What it adds |
|---|---|
| `registerTool(tool, opts)` | An agent tool, or a factory called per tool context. With `optional: true` the tool stays hidden until an agent's `tools.allow` names the tool, the extension id, or `group:plugins`. In an operator package (below), a factory is also called once at registration with the registry probe context (agent id `__registry_probe__`) and must return its definition then, or the tool is not granted. |
| `on(name, handler)` and `registerHook(events, handler)` | Lifecycle hooks. Twenty-five typed names, from `before_model_resolve` and `before_prompt_build` through `before_tool_call`, `message_received`, `session_start` and `gateway_stop`. |
| `registerGatewayMethod(method, handler, opts?)` | One RPC method on the runtime's method table. Undeclared plugin methods require `operator.admin`; pass `{ scope: "operator.read" }` or `{ scope: "operator.write" }` if apps or keys should call them. |
| `registerHttpRoute({ path, handler, auth, match })` | An HTTP route. `auth` is `gateway` or `plugin`; `match` is `exact` or `prefix`. |
| `registerService({ id, start, stop })` | A long-lived background service, started after registration with the configuration, workspace directory, state directory and a logger. |
| `registerChannel` | A messaging channel. Channel entries use `defineChannelPluginEntry` from `player-one/plugin-sdk/core` so they inherit the channel wiring. |
| `registerProvider`, `registerSpeechProvider`, `registerMediaUnderstandingProvider`, `registerImageGenerationProvider`, `registerWebSearchProvider` | The five capability provider families. |
| `registerCommand` | A slash command handled before the model is called. |
| `registerCli(registrar)` | Subcommands on the CLI. |
| `registerContextEngine`, `registerMemoryPromptSection` | Exclusive slots: one holder at a time, chosen by `plugins.slots`. |
| `registerInteractiveHandler`, `onConversationBindingResolved` | Button callbacks on interactive channels, and binding resolution events. |

Two rules constrain a registration. A method that collides with a core method is refused by name and recorded as an error diagnostic, so an extension cannot shadow core RPC. Prompt-mutating hooks are gated by `plugins.entries.<id>.hooks.allowPromptInjection`: set it to false and `before_prompt_build` is dropped with a warning, while `before_agent_start` keeps only its non-prompt fields.

HTTP routes are first come, first served. A route whose path and match already exist is refused unless the same extension asks for a replacement, and an overlapping path registered with a different `auth` value is denied outright.

## The load sequence

1. The runtime runs its boot sequence, then `installPlayerOneRegistrations` (`runtime/src/gateway/player-one-registrations/install.ts`) puts core's own methods, tools, hooks, services and routes in place.
2. The advertised method list is snapshotted. Anything registered after this point is checked against it.
3. `loadGatewayPlugins` discovers candidates from four origins: the bundled directory inside the installed package, `<state dir>/extensions` (`~/.1p/extensions` on a single-machine install), `<workspace>/.1p/extensions`, and every entry in `plugins.load.paths`.
4. Manifests are read into a registry. Duplicate ids are resolved by ranking origins, and candidates outside a trusted, non-world-writable path are rejected.
5. Enable state is resolved per candidate.
6. Each enabled entry module is loaded (TypeScript through jiti) and `register(api)` runs, once per process per generation. Later callers see filtered views of the same entries.
7. `startPluginServices` starts every registered service, the registry's first and core's after.

## The allow list

`resolveEnableState` in `runtime/src/plugins/config-state.ts` answers in a fixed order: `plugins.enabled: false` stops everything; `plugins.deny` refuses next; `plugins.entries.<id>.enabled: false` refuses; a workspace-origin extension is off unless allow-listed or explicitly enabled; the holder of `plugins.slots.memory` is on; **a non-empty `plugins.allow` refuses anything not listed**, including extensions named in `plugins.load.paths`; `plugins.entries.<id>.enabled: true` turns one on; a bundled extension is on only if its manifest sets `enabledByDefault` or its id sits in `BUNDLED_ENABLED_BY_DEFAULT`; anything left is on.

One exception sits on top. A bundled channel extension whose `channels.<id>.enabled` is true is let through the disabled-by-default and allow-list refusals, so a channel connected after boot starts without a restart. An explicit deny or `enabled: false` still wins.

## Where the boundary lies

Extension production code imports only `player-one/plugin-sdk/<subpath>` plus its own local barrels. Core `src/**`, `src/plugin-sdk-internal/**` and another extension's `src/**` are all off limits. The published surface is 155 subpaths declared in `runtime/package.json`; a new seam means a module under `runtime/src/plugin-sdk/`, an entrypoint file, a package export and a graph budget, which `runtime/scripts/add-seam.mjs` registers together.

Nine lint scripts hold the line, among them `lint:extensions:no-src-outside-plugin-sdk`, `lint:extensions:no-plugin-sdk-internal`, `lint:plugins:plugin-sdk-subpaths-exported` and `lint:plugins:no-extension-imports`, which stops core reaching back into an extension. Changing the surface means regenerating the baseline with `pnpm plugin-sdk:api:gen`. Entry modules take `definePluginEntry` from `player-one/plugin-sdk/plugin-entry` rather than the heavier `core` barrel, and a guardrail test enforces it. The package is named `player-one`.

Paths are the other half of the boundary. An extension reads configuration from `api.config` and `api.pluginConfig`, takes the state directory from its service context, and uses `player-one/plugin-sdk/state-paths` for anything else. Deriving a location from `os.homedir()` or a hardcoded directory is wrong: the resolver answers differently on a fresh install and an upgraded one. See [The canon: one owner per fact](canon.md) and [Configuration](configuration.md).

## What ships today

Eighty-two directories, of which eighty are extensions and two hold shared helper modules.

| Kind | Count | Notes |
|---|---|---|
| Channel extensions | 20 | Each declares `channels` in its manifest and surfaces on Admin > Communications (`/admin/connections`). |
| Provider extensions | 36 | One per supported provider id, forty-six ids in all. See [Models, providers and routing](../subsystems/models.md). |
| Web search providers | 6 | Two also register a tool. |
| Speech and media understanding providers | 4 | Text to speech, and transcription. |
| Memory extensions | 2 | `kind: "memory"`, competing for the memory slot. |
| Tool and skill packs | 4 | Including `diffs` (a tool plus an HTTP route plus a shipped skill) and `llm-task`. |
| Runtime services and commands | 8 | Sandbox and harness backends, device pairing, voice commands, diagnostics. |

Extensions are configured by asking the assistant, which drives the same runtime methods the Admin pages use; Admin > Communications and Admin > Accounts & Pools (`/admin/accounts`) are where the result is checked. The `plugins` CLI group lists, inspects, enables, disables, installs and updates them.

## Operator extensions

Whoever runs an install can customise it with operator extensions: packages in an operator folder that load on every boot and that the tenant cannot switch off. The plan, with the decisions behind it, is `private-repo/1p/plans/install-extensions/PLAN.md`; the code is `runtime/src/plugins/operator-extensions/`.

| | |
|---|---|
| Folder | `/etc/1p/extensions` by default. `PLAYER_ONE_OPERATOR_EXTENSION_DIRS` (a path list) replaces it. |
| Package | One folder: `1p.plugin.json` with `id`, `version` and `gateway` (a semver range of gateway versions), and optionally `toolRoles` and `forceLoad`, plus either or both of `skills/` and `skill-data/`. The layout is fixed; the manifest names no paths. A package that ships `prompt.md` is refused: its rules are force-loaded skills. |
| Trust | The folder, the package and every file in it owned by root and writable by nobody else. A symlink, a hard link or anything but plain files and folders refuses the whole package. |
| Force-load | `forceLoad` is `{ "add": [...], "replace": [...] }`. `add` names `nano-*` skills the package ships, which core appends to every force-load list that carries `nano-guard`: every ordinary role and every sandboxed agent, the tenant's own per-agent lists included, never passthrough or Engram. They are applied as the list is read, at the end of `getEffectiveSkillsConfig` after the tenant's per-agent merge, in package id order and then declaration order, so nothing is written to `prompt-config.json` and a tenant's list cannot drop or move them. They sit in the shared cached prefix after the core nano skills, byte-identical for every agent, and change only when the package does. `replace` names bundled skills the package ships its own same-named copy of. The operator copy wins every name clash anyway, so `replace` is an assertion: a declared replacement the package does not ship refuses the package rather than leaving the bundled file in force. A replacement keeps the bundled skill's slot, so a host's strict `nano-guard` sits where the gentle one does. There is no `remove`: a package adds and replaces only, so `nano-guard` is never taken out. Refused, the whole package: `forceLoad` that is not that shape or has another key, a name listed twice or in both lists, an `add` name that is not `nano-*` or names a bundled skill, a `replace` name that names no bundled skill, a declared name the package ships no `SKILL.md` for in `skills/` or `skill-data/`, a declared name whose copy that is read has no body, and a declared `nano-*` file over 8 KiB. The copy that is read is the one the resolver and the host rules take: the first non-empty `SKILL.md`, `skills/` before `skill-data/`, in the first package by id that ships the name. That can be an earlier package's copy, which is then checked in place of the declaring package's own. A persisted `nano-*` name that neither the bundle nor any package provides is dropped as stale, as the list is read and by the boot pass that rewrites `prompt-config.json`. The loaded line reports `forceLoad=` and `replace=`. Code in `runtime/src/plugins/operator-extensions/` (`manifest.ts`, `load.ts`, `force-load.ts`) and `runtime/src/agents/prompt-config/operator-force-load.ts`. |
| Host rules | `nano-guard`, then every package's `add` skills, each read from the operator packages first and then from the bundled skills, never from a workspace, custom, global or project copy, so the tenant cannot shadow them. Each renders as `## <name>/SKILL.md` and its body, the same bytes the force-loaded block gives it, with no host path (`runtime/src/plugins/operator-extensions/host-rules.ts`). An install with no packages has the gentle `nano-guard` alone. The host rules lead every route where Player One writes the prompt but force-loaded skills do not reach: a custom base prompt, an agent with skill preload off, the system prompt of a CLI backend that takes one (`claude-cli`), and a Fast voice call's instructions, where they are never clipped. On the standard path the same skills are already in the shared prefix, so nothing renders twice, and there they resolve like any force-loaded skill. A package's copy outranks every other source, so a host's `forceLoad.replace` cannot be shadowed on that path either. Without a package copy, a workspace, role, custom or global copy of `nano-guard` still wins over the bundled one on the standard path (the owner's own install), while the routes above ignore it and send the bundled text. Where Player One does not write the system prompt, the host rules lead the first prompt of every new session instead, above a `---` divider, after a fixed line (these are the host's rules; where a rule names a skill or tool the harness lacks, apply the stop and ask the user). This covers a CLI backend with no system-prompt argument (`codex-cli`) and every ACP coding harness (Claude Code, Codex, Gemini CLI and the rest). A resumed session and later turns are not sent it again, because the harness keeps its first prompt in its own history; a oneshot ACP session is sent it on every turn, because each of its turns starts a fresh harness session. Native channels are not used: not every harness takes a system prompt per session, Codex's instruction keys depend on the CLI version, and `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` are the tenant's own files. A harness session keeps the text it was first sent: one that existed before a package was installed, or that resumed a session started elsewhere, runs without it, and a later package version does not reach it. A harness session whose resume fails is held, never started fresh (`runtime/src/acp/runtime/resume-held.ts`), so its chat doesn't carry on in a new session without the text. Harness compaction can still summarise the text away in a long session. Not reached: the Engram agent, and an agent whose prompt config suppresses its base prompt (`basePrompt.mode: "none"`, as passthrough is configured). |
| Skills | `skills/` entries are searchable and loadable; `skill-data/` entries are loadable only. An operator skill outranks every other source for the same name, the active project and the workspace included. Force-loaded skills resolve the operator copy for every agent, sandboxed agents included; a sandboxed agent's own skill loading and the passthrough agent stay jailed away from operator skills. |
| Required | `PLAYER_ONE_REQUIRED_EXTENSIONS` lists ids the gateway refuses to start without (`evt=operator-extension-required-missing`). |
| Code | A package with an entry module loads as a plugin marked `operatorExtension`: it outranks any same-id copy, is enabled whatever `plugins.*` says (but `plugins.enabled: false` still removes its tools, with every core factory tool, until a separate fix lands), ignores the tenant's `plugins.entries` (config, hooks policy) and takes its config from its own `config.json`. It still needs `configSchema`. A plugin tool can never take a core tool's name (#74). |
| Tools | Each tool the package's code registers is recorded in the tool catalogue, so `tools_search` and `tools_load` find it, and granted to every main, coordinator and worker agent, or only to the roles the manifest's `toolRoles` names (`main`, `coordinator`, `worker`; anything else refuses the package). The grant is read at run time and never written to `1p.json`; a tenant's per-agent `deny` still removes the tool. Never granted: sandboxed agents, Engram, passthrough, imported agents, a deny-all policy, an exclusive `allow` (public and support agents) and any other profile. Refused, one tool at a time: a name that is not lowercase letters, digits, underscores and hyphens starting with a letter, or that carries the `oc_` prefix or an alias spelling; a core tool's name, with or without `oc_`; a name another operator package claimed first (packages load in id order); a tool named after its own package; a tool without a description; and a factory that does not answer the probe. An optional tool is neither recorded nor granted, and a warning says so. A tenant plugin's tools are not granted. A claimed name is the package's alone: no other plugin's tool is built under it, in any spelling a policy reads as it, even in a run where the package's own factory builds nothing, and `tool_create` refuses it. A core tool that only a run builds, such as a channel's agent tool, keeps the name and withdraws the claim until the gateway restarts. Code in `runtime/src/plugins/operator-extensions/tools.ts`, `runtime/src/plugins/operator-extensions/tool-names.ts` and `runtime/src/agents/tools/policy/operator-tool-grant.ts`. |
| Host apps | `player-one/plugin-sdk/host-apps` is for operator packages only: it is left out of every other plugin's alias map. It lists, launches and reconciles host apps, and it carries six calls that each take the package's own `api` (the object `register(api)` received). The gateway answers any other caller `operator_only` at call time, because only an `api` the registry built for an operator package is marked (`runtime/src/plugins/operator-callers.ts`). This guards against mistakes, such as a plugin calling something not meant for it. It is not a security boundary: every plugin runs in the gateway's process, which holds the live Vault and the other stores on shared globals, so it does not stop a plugin that sets out to get round it. `ensureHostApp` and `removeHostApp` add, update or remove a permanent app the package owns in `site-mounts.json`; the `hosting` tool lists no such row and refuses every action on one (`operator_owned`). `connectRouterAsOperator` and `disconnectRouterAsOperator` run `connect_router`'s steps without its confirm, and `providers.delete`'s removal; the disconnect removes only a router whose linked management key the package made itself, and answers `not_owner` for any other. `generateOperatorSecret` and `deleteOperatorSecret` make and remove an operator-held Vault item that no agent, project or integration is granted; its value is handed back once, in process, and goes nowhere else. Every call answers `{ ok: false, code, message }` rather than throwing. A gateway older than these calls does not export them, so a package imports the subpath as a namespace and checks each call exists. It also exports `HOSTED_ROUTER_EMPTY_KEEPS_TRIAL = true` to signal that allowing an empty CLIProxyAPI router keeps a free trial until the router lists a model, which an operator package checks before setting up a new hosted router. Code in `runtime/src/gateway/host-apps-operator.ts` and `runtime/src/plugins/host-apps-bridge.ts`. |

Both variables are host-only (`runtime/src/infra/runtime-location-env.ts`), so `1p.json` `env.vars` and the state-dir `.env` cannot set them. Every load and refusal logs a line: `evt=operator-extension-loaded` and `evt=operator-extension-refused` with the path and the reason. Each granted tool logs `evt=operator-tool-granted` with its roles, and each refused one (an optional tool and a withdrawn claim included) `evt=operator-tool-refused` with the reason.

## Testing one

Tests are colocated `*.test.ts` files inside the extension. The usual unit test calls the default export's `register` with a stub API and asserts what came back, building the stub with `createTestPluginApi` from `runtime/test/helpers/extensions/plugin-api.ts`. `pnpm test:extension` runs the suites for changed extensions and `pnpm test:extensions` runs them all. After a manifest change, `pnpm check:bundled-plugin-metadata` confirms the generated snapshot still matches. Loader behaviour, enable rules and collision refusals are covered in `runtime/src/plugins/`. Anything exercising the loader's own paths needs a build first, because those paths execute `dist/extensions/*`.

## The contrast with core

`runtime/src/gateway/player-one-registrations/install.ts` uses the same shapes but routes each to a core registry, and `registration-order.json` pins what it produces: 149 methods, 28 hooks, 31 tool factories, three services and one route prefix. That file is why an extension cannot take a core method name. Those registrations arrived when the team orchestration plugin was folded into the runtime, a migration completed on 31 August 2026 and recorded in [Plugin migration status](../develop/plugin-migration.md).

## Related

- [Runtime overview](README.md)
- [Tools and tool policy](tools.md)
- [Skills mechanism](skills.md)
- [Configuration](configuration.md)
- [The canon: one owner per fact](canon.md)
- [Protocol and connection](protocol.md)
- [Channels and communication](../subsystems/channels.md)
- [Models, providers and routing](../subsystems/models.md)
- [Plugin migration status](../develop/plugin-migration.md)
- [Testing](../develop/testing.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
