---
name: config-tools
description: "Writing global `tools.*` configuration -- allowlists, exec policy, web search/fetch, media understanding, links, subagents, sandbox, agent-to-agent, elevated, loop detection, filesystem, sessions visibility and message cross-context. Also the permission modes (Conservative, Most things, Everything) that decide what an agent may run, and `permission_request`, the only way an agent gets more access. Read before changing what any agent can or cannot do, or when a command keeps asking."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F527"
disable-model-invocation: true
---

# `tools.*` -- global and per-agent tool policy

## Resolution order (most agents are surprised by this)

For any given tool call:
1. `tools.deny` (global) -- absolute block
2. `gateway.tools.deny` -- runtime-wide block
3. `agents.list[].tools.deny` -- per-agent block
4. `tools.allow` (global) -- absolute allowlist if set (overrides profile)
5. `tools.alsoAllow` -- additive on top of profile
6. `agents.list[].tools.alsoAllow` -- additive per agent
7. `tools.byProvider.<provider>` -- per-channel/provider scope

Two facts the order above does not show. A `profile` grants core tools only; every plugin tool (`oc_*`, `teammate`, `operator_notify`, `tools_load`) reaches an agent through `alsoAllow`, an exclusive `allow`, or the runtime floor. The floor (`tools_load`, `operator_notify`, and `teammate` unless an exclusive `allow` omits it) survives any `deny` except `deny: ["*"]`; sandboxed, passthrough and engram agents have no floor. For how the layers resolve at turn time, see the Tools and tool policy reference (`docs/technical/runtime/tools.md`).

**Where a per-agent entry actually lives, before you go reading files.** `agents.list[]` is the SHAPE, not the address. On an install in files mode the list in the config document is empty and each agent is its own file at `<state dir>/agents/<id>/agent.json`, where the entry sits under a nested `agent` key rather than at the top level. Both traps are real: an audit that reads the config's `agents.list` sees nothing and concludes every agent has no policy, and one that reads the file but forgets the nesting concludes the same. A live audit on 2026-09-10 reported all twenty-two agents as missing every tool, and both halves of that were artefact.

So do not read the files to answer "what can this agent call". Ask `agent.tools.get`, which returns the stored group, the overrides, the RESOLVED policy and the agent's current config together, from whichever layer is authoritative on that install. Read the file only when you need to know which layer a value came from.

Per-agent `allow`/`deny`/`alsoAllow`/`profile` resolves into `agents.list[].tools.*`, but it is not a generic config-write surface. Operators change it in **Agents > Advanced > Tools**; programmatic operator clients use the `agent.tools.set` RPC. Never write per-agent `tools` or `tools.*` through `site_admin`, including inside a batch.

## Tool profile system

```
tools.profile               -- named global baseline
agents.list[].tools.profile -- per-agent override
```

Profile names are managed by the platform's tool-group system (`main`, `coordinator`, `worker`, `support`, `passthrough`), defined in `docs/technical/runtime/tools.md`.

## `tools.exec` -- shell execution

```
tools.exec.host          -- execution host strategy (local vs delegated)
tools.exec.security      -- sandbox/approval posture selector
tools.exec.ask           -- approval strategy
tools.exec.node          -- node binding (for delegated exec)
tools.exec.nodeHost      -- allow | deny (default allow): may a call ask for host="node"
tools.exec.applyPatch.enabled                        (experimental, OpenAI models)
tools.exec.applyPatch.workspaceOnly                  -- default true; false is dangerous
tools.exec.applyPatch.allowModels                    -- e.g. ["gpt-5.2", "openai/gpt-5.2"]
tools.exec.notifyOnExit (default: true)                 -- interactive in-memory completion callback; never scheduled or orchestrated
tools.exec.notifyOnExitEmptySuccess                        -- deprecated compatibility key; callbacks always report empty success
tools.exec.pathPrepend                               -- prepend dirs to PATH
tools.exec.safeBins                                  -- allow stdin-only safe binaries without allowlist
tools.exec.strictInlineEval                          -- require approval for `python -c`, `node -e`, etc.
tools.exec.safeBinTrustedDirs                        -- extra trusted dirs (PATH entries are NEVER auto-trusted)
tools.exec.safeBinProfiles                           -- per-binary positional limits + allowed/denied flags
tools.exec.approvalRunningNoticeMs
```

**`tools.exec.nodeHost`** governs the node host on its own, apart from `tools.exec.host`. An explicit `host: "node"` runs on the user's paired Sidekick computer whatever the default host is, because that computer is the user's own opt-in and its access mode is the gate; `deny` refuses it unless node is also the configured default host. Set the default host to `node` only when you want every command there.

**`tools.exec.strictInlineEval: true`** is a sensible hardening default. It downgrades blanket allowlists to ask-each-time for inline-eval forms.

## Permission modes -- what an agent may run here

Commands an agent runs on this computer, whichever host it names, follow its permission mode rather than `tools.exec.security` and `tools.exec.ask`: **Conservative** asks before every program not yet allowed, and asks for inline code, heredocs and disguised commands even for an allowed one; **Most things** runs the everyday tools (`ls`, `git`, `python3`, `curl`, the PDF and document tools such as `pdfinfo`, `weasyprint` and `pandoc`, and the like) and asks once for anything new; **Everything** runs anything. A card names every new program in the line, however it is chained or piped; a leading `cd` never asks. A recursive forced delete (`rm -rf` in any spelling) never runs on its first call in any mode: exec answers `confirm-required` with what each target is (a file or folder, where a link leads, inside the workspace or not, how much is under it, what git would lose) and a one-time token, and the agent runs the same command again with `confirm` and a `reason` once it has checked them. The token works once, for that exact command and folder, in that run, for about two minutes. Under Everything that is the only step; where the mode asks the operator about `rm`, the card follows the confirmation and offers Always like any other program, and Always spares the operator the card, never the agent's confirmation. The filesystem root, a home folder, Arc's state directory and config home, a protected path and a target a symlink takes out of the workspace are refused whatever the token or the allowlist says. A program answered Always runs from then on with any arguments, and one blocked on the Permissions tab never runs. The paired computer (`host: "node"`) keeps its own access mode, and a sandboxed agent's commands run in its jail. The modes live in the approvals file (the site default and each agent's own), and the operator sets them on the agent's **Settings > Permissions** tab or in a chat's **Chat settings**, under **All chats › Security** (the chat's agent's own level or **Use global default**, and under the **Global settings** line the **Default for all agents**, which leaves agents with their own level as they are).

No agent changes permissions, its own or another agent's: a file tool that would write the approvals file, the config, the tool settings (`plugin-state.json`), an agent's record or the tool-group database is refused, and a plain shell command that writes one directly is held with `confirm-required` until the agent confirms it once. To get more access, for itself or another agent, an agent calls `permission_request` (a mode, tools, or for a sandboxed agent it owns, workspace shares or admin rights) with one sentence of reason; the operator answers on a card in that chat, and the answer comes back as a turn. Ask for what the task needs, and do not ask the operator about it again while the card is waiting.

## `tools.web` -- search and fetch

```
tools.web.search.enabled
tools.web.search.provider              -- an old setting: read once into the Web Search list at boot, then ignored (the page and `models set` choose)
tools.web.search.maxResults (1-10)
tools.web.search.timeoutSeconds
tools.web.search.cacheTtlMinutes

tools.web.fetch.enabled
tools.web.fetch.maxChars
tools.web.fetch.maxCharsCap            -- hard cap (config + tool calls)
tools.web.fetch.timeoutSeconds
tools.web.fetch.cacheTtlMinutes
tools.web.fetch.maxRedirects (default 3)
tools.web.fetch.userAgent
tools.web.fetch.readability            -- Readability HTML extraction
tools.web.fetch.firecrawl.enabled
tools.web.fetch.firecrawl.onlyMainContent (default: true)
tools.web.fetch.firecrawl.maxAgeMs
tools.web.fetch.firecrawl.timeoutSeconds
```

Web search and web fetch's Firecrawl step run on the provider's connection, the one made on the Accounts page (Admin → Accounts & Pools); no key or endpoint goes in `tools.web`, and no key in the environment is used. Each search provider runs on one provider's connection: `brave` on Brave Search, `exa` on Exa, `tavily` on Tavily, `firecrawl` on Firecrawl, `gemini` on Google, `kimi` on Kimi (`moonshot`), `perplexity` on Perplexity, `openrouter` (Perplexity Sonar) on OpenRouter; `duckduckgo` needs none. To switch search on for a provider, connect it there, then set `provider` if "auto" would not pick it. "auto" takes the first provider whose connection can serve, else DuckDuckGo, and its answer then says no search provider is connected. A chosen provider that is not connected answers `provider_not_connected` and tells the operator to connect it on the Accounts page; it never switches to another provider, so the operator's choice holds.

## `tools.media` -- image/audio/video understanding

`tools.media.models[]` is the shared fallback list for media tools. Each entry follows `MediaUnderstandingModelSchema` (`.strict()`): `provider`, `model`, `capabilities` (array of `"image"|"audio"|"video"`), `type` (`"provider"|"cli"`), `command`, `args`, `maxChars`, `maxBytes`, `prompt`, `timeoutSeconds`, `language`, `providerOptions`, `deepgram`, `profile` (the account of that provider's connection the entry must use; for transcription and video an entry whose account cannot serve is skipped), `preferredProfile` (the account it prefers).

A provider entry takes its key and endpoint from the provider's connection on the Accounts page (Admin → Accounts & Pools), and from nothing else: there is no `baseUrl` or `headers` setting (retired, removed on load), and no key in the environment is used. Audio transcription and video description call the provider's API on that connection; image description runs on a chat model, as chat does. An entry whose model is turned off for its use (Turned off on Vision & PDFs or on Voice > Services; an entry that names no model stands for its provider's default) is skipped, and its attempt says so: it runs again once the operator turns the model back on.

Per-modality:

```
tools.media.image.{enabled,maxBytes,maxChars,prompt,timeoutSeconds,attachments,models,scope}
tools.media.audio.{enabled,maxBytes,maxChars,prompt,timeoutSeconds,attachments,models,scope}   -- `models`: plain provider entries are read once into the Voice notes order on Admin > Voice > Services; a command or an entry with settings of its own still runs first
tools.media.video.{enabled,maxBytes,maxChars,prompt,timeoutSeconds,attachments,models,scope}
tools.media.concurrency
```

`attachments` -- shape: `{mode: "first"|"all", maxAttachments, prefer: "first"|"last"|"path"|"url"}`.

## `tools.links` -- link understanding pre-processing

```
tools.links.enabled
tools.links.maxLinks
tools.links.timeoutSeconds
tools.links.models[]                  -- LinkModelSchema: {type: "cli", command, args, timeoutSeconds}
tools.links.scope                     -- allow/deny channel rules
```

## `tools.subagents`

```
tools.subagents.tools.{allow,alsoAllow,deny}
agents.list[].subagentTools.{allow,alsoAllow,deny}
```

## `tools.sandbox`

```
tools.sandbox.tools.{allow,alsoAllow,deny}
```

## `tools.agentToAgent`

Cross-agent calls.

```
tools.agentToAgent.enabled            -- default ON; set false to hard-disable
tools.agentToAgent.allow[]            -- agent IDs (or globs); a non-empty list restricts BOTH sides
```

Default on. A non-empty `allow` list must match the requester AND the target agent id -- listing only the target still denies the send. Empty list or `"*"` means allow-all. Same-agent sends are always allowed, and a subagent carries its owning agent's id (`agent:test5:subagent:<uuid>` counts as `test5`).

## `tools.elevated`

Privileged tools (host shell, config edit, etc.).

```
tools.elevated.enabled
tools.elevated.allowFrom[]            -- channel-native sender IDs (e.g. "whatsapp:+15551234567")
```

**Pair them.** Enabling without a narrow `allowFrom` exposes elevated actions to any sender in the channel. `'*'` is ignored in `allowFrom` -- you must use explicit identities.

## `tools.loopDetection`

```
tools.loopDetection.enabled (default false)
tools.loopDetection.historySize (default 30)
tools.loopDetection.warningThreshold (default 10)
tools.loopDetection.criticalThreshold (default 20)
tools.loopDetection.globalCircuitBreakerThreshold (default 30)
tools.loopDetection.detectors.genericRepeat (default true)
tools.loopDetection.detectors.knownPollNoProgress (default true)
tools.loopDetection.detectors.pingPong (default true)
```

## `tools.fs` -- filesystem tool restrictions

```
tools.fs.workspaceOnly (default false)   -- restrict read/write/edit/apply_patch to workspace
```

Set true in any deployment where agents shouldn't touch files outside the workspace.

## `tools.sessions.visibility`

```
tools.sessions.visibility -- "tree" (default) | "self" | "agent" | "all"
```

`"tree"` = current session + spawned subagent sessions. `"all"` cross-agent reads still require `tools.agentToAgent` to be enabled.

## `tools.message.crossContext`

```
tools.message.allowCrossContextSend             -- legacy override
tools.message.crossContext.allowWithinProvider (default true)
tools.message.crossContext.allowAcrossProviders (default false)
tools.message.crossContext.marker.enabled (default true)
tools.message.crossContext.marker.prefix         -- supports "{channel}"
tools.message.crossContext.marker.suffix         -- supports "{channel}"
tools.message.broadcast.enabled (default true)
```

## Common writes

### Disable a tool everywhere

```
site_admin({
  action: "update_config",
  section: "tools",
  updates: { deny: ["image_generate"] }
})
```

Use the canonical tool name as it appears in tool listings (`write`, `edit`, `exec`, `image_generate`, `hosting`, `oc_browser`, etc.) -- not dotted paths.

### Allow elevated bash from one specific operator

`tools.elevated` and `commands.bash` live in different top-level sections; use `batch` to apply them atomically:

```
site_admin({
  action: "batch",
  operations: [
    { action: "update_config", section: "tools", updates: { elevated: { enabled: true, allowFrom: ["telegram:555000123"] } } },
    { action: "update_config", section: "commands", updates: { bash: true } }
  ]
})
```

### Change one agent's tools

Ask the operator to use **Agents > Advanced > Tools** for that agent. The UI writes the named group and explicit overrides through `agent.tools.set`, then reconciles the resolved policy. `site_admin(update_agent)` rejects both a whole `tools` object and dotted `tools.*` fields so a partial array cannot erase the rest of an agent's role policy.

## Restart impact

Most changes are hot-applied. `tools.exec.host` / `tools.exec.security` changes apply to subsequent exec calls.

## Failure modes

- **Loop detection too tight.** Setting `criticalThreshold: 5` means most tool sequences look like loops. Start with defaults; tune only if you see actual runaway loops.
- **`safeBinTrustedDirs` widened too far.** Adding generic dirs (e.g. `/usr/local/bin`) effectively whitelists everything in them. Use narrow, dedicated dirs.
- **`tools.elevated.enabled: true` without `allowFrom`.** Elevated actions reach any sender. Lock down or revert immediately.
