---
name: config-safety
description: "MANDATORY before any write to 1p.json, whether by agent file-edit, 1p config set, the runtime config.patch or config.apply RPC, or any other path that mutates the config file. The schema is strict zod on every section, so one unknown key or one wrong enum value stops the runtime starting on the next restart and takes the platform offline until someone with shell access edits the file by hand. Read this and the relevant config-section child skill before the write."
tier: deferred
tags: [config, player-one, schema, validation, safety, providers, models]
metadata:
  player-one:
    emoji: "\U0001F6E1"
    always: false
    summary: "Mandatory before any change to platform config (1p.json) by any route (site_admin update_config or update_agent, config.patch, config.apply, a file edit): the schema is strict, so one unknown key or wrong enum value stops the runtime starting. Covers which writer to use, deleting a key, confirming with the operator, the section map to each config-* child skill (models, agents, tools, channels, plugins, secrets, hooks, auth and the rest), and recovering a broken config. Any agent."
disable-model-invocation: true
---

# Config Safety -- mandatory schema gate

Read this **before** writing to `1p.json`. After is too late.

## What "bad write" actually does

The runtime re-reads `1p.json` on every restart and validates it against [player-one/src/config/zod-schema.ts](../../../player-one/src/config/zod-schema.ts). Every schema is `.strict()`. If validation fails:

1. Runtime exits with code 1, printing `Config invalid` + the failing path.
2. Runtime startup and readiness probes fail. The deployment remains unavailable.
3. The dashboard shows "Error: Upgrade failed" -- misleading. The pod is in CrashLoopBackOff because the file you wrote is unloadable.
4. Recovery needs shell on the host: scale deploy to 0, mount the PVC in a fix-pod, hand-edit the JSON, scale back. The customer cannot self-heal.

This is old tracker issue #63. Treat any write as a potential platform shutdown.

## The non-negotiables

1. **Use the sanctioned writer.** `site_admin` (action `update_config` / `update_agent` / `batch`) validates against the schema, takes a lock, snapshots a backup, atomically rewrites, and returns the diff. It is the only writer that survives in v0.2.29+. Don't try to shell out to `1p config set` (that CLI isn't available in the container) and don't try to `write`/`edit` the file (deny rule).
2. **Strict mode means unknown keys are fatal.** Every zod schema uses `.strict()`. If you add a property that isn't in the schema for that section, the runtime refuses to start. There is no "merge tolerant of extra fields" mode. The #63 case was exactly this: an `output` key on a model entry that the schema does not accept.
3. **Enums are closed.** If a field has a fixed set of values (provider `api`, `gateway.bind`, `logging.level`, `queue.mode`, etc.) and you write a value outside the enum, the runtime refuses to start. Look up the enum in the child skill for that section before guessing.
4. **Restart is implicit.** Most config changes apply via the reload watcher in hybrid mode -- if the change is "hot-safe" it applies in-process; otherwise the runtime restarts. Either way, expect a restart window. Tell the operator first.
5. **Never inline secrets.** API keys, tokens, OAuth secrets, passwords: write a `SecretRef` (`{source, provider, id}`), never a raw string. The `config-secrets` child has the contract.
6. **The platform you're running on is the one you can break.** If the platform goes down, you cannot restore it from inside the chat that was running on it. Your own session ends.

## How to actually write config

The sanctioned general config writer is `site_admin`. It takes a per-request lock, validates against the strict schema, snapshots the live file into `config-backups/<ts>.bak.json`, atomically rewrites the target (resolving the state-dir symlink), and returns the before -> after diff. Per-agent tool policy is the exception: operators manage it in **Agents > Advanced > Tools** through `agent.tools.set`, and `site_admin` rejects agent `tools` and `tools.*` fields. **Direct file writes to `1p.json` are blocked** at the tool layer (since v0.2.29).

The actual config file path is shown in the System paths block of your system prompt -- you don't need to hardcode it, and it differs between k8s tenants (`PLAYER_ONE_STATE_DIR/1p.json`) and bare-metal installs (`~/.1p/1p.json`). Use `site_admin` actions and the runtime looks the file up correctly.

| Surface | When | Validation | Notes |
|---|---|---|---|
| `site_admin` action `update_config` | The default. Any agent-side config write. | Schema + lock + atomic + diff + auto-backup | Pass `section` (top-level key) + `updates` (shallow-merged, key by key, into that section). Returns the diff. **Cannot delete** -- see below. |
| `site_admin` action `update_agent` | Editing one agent's identity, display or skills fields | Same as above, scoped to the matching `agents.list[]` entry | `agentId` + `updates` (e.g. `{name, "identity.emoji"}`; the name, emoji and `identity.avatar` picture land on the agent's contact card, not in 1p.json). Per-agent tool policy is rejected; use Advanced > Tools. A `skills` name that exists nowhere is refused (`unresolved_skills`); take names from `skills_search`. |
| `site_admin` action `batch` | Several updates atomically | Same | Array of `update_agent` / `update_config` operations; all-or-nothing. |
| Runtime `config.patch` RPC | Programmatic via WS (rare from agents) | Server-side; rate-limited 3/req; `acknowledged_skills_loaded: true` required | Root merge-patch (RFC 7386). Path-less. See "raw is a root merge-patch" below. |
| `write` / `edit` / `apply_patch` on `1p.json` | **Blocked.** | n/a | The file path is in `tool-deny` since v0.2.29. Attempts return an error pointing back to `site_admin`. |

### Two ways direct file edits used to go wrong (background)

`site_admin` is the writer because the Write/Edit tools did not preserve the rest of the file. Two failure modes drove the deny:

1. **Partial content write** -- a fresh JSON document containing only the section the agent remembered, losing 30 KB of unrelated `agents`, `channels`, `bindings`, etc. that were in the file. Valid JSON but a different config. The runtime loads it; subtle parts of the system silently stop working. Recovery is a backup restore.
2. **Trailing-garbage corruption** -- shorter content written over a longer file with a tool that does not truncate, OR two writers racing. The first N bytes are valid JSON ending in `}`, then leftover bytes from the previous content appear after the close. `JSON.parse` fails with `Unexpected non-whitespace character after JSON at position <N>`. The runtime used to crash-loop at boot; Player One's boot recovery now repairs this under the shared config transaction before any migration or plugin discovery. Recovery procedure for the manual case is still in the "Recovery" section below.

Neither failure is caught by schema validation -- the document is well-formed JSON (or *almost* well-formed, in case 2). The schema only sees what survived the write. That's why `site_admin` validates *and* atomically rewrites.

### Required flag on `config.patch` / `config.apply` / `config.set` (G1 gate)

The G1 runtime fork refuses any of these RPCs unless the params include `acknowledged_skills_loaded: true`. Refusal is the runtime's way of forcing you back through this skill router before a write. The error names the skills to load and the field to set; once you've loaded `nano-config-safety` -> `config-safety` -> the right `config-<section>` child, call again with the flag.

Examples (agent side, via the `gateway` tool):

```
runtime({ action: "config.patch", raw: "...", baseHash: "...", acknowledged_skills_loaded: true })
runtime({ action: "config.apply", raw: "...", baseHash: "...", acknowledged_skills_loaded: true })
```

Raw RPC (UI / direct WS) -- include the flag in `params`:

```
{ method: "config.set", params: { raw, baseHash, acknowledged_skills_loaded: true } }
```

The flag is not a substitute for the rest of this skill -- dry-run, operator confirmation, and per-section gotchas still apply. The flag only asserts that you've loaded the safety material; the runtime still rejects schema-invalid writes.

### `config.patch` / `config.apply` `raw` is a ROOT merge-patch -- there is no `path`

`raw` is applied as a JSON merge-patch (RFC 7386) at the config **root**. There is **no** `path`/subtree parameter -- pass one and it is silently ignored, dropping your fields at root where `.strict()` rejects them (`<root>: Unrecognized keys: ...`). This is the trap behind the email-account-setup failure (#26).

- To change a nested key, send the full object from the root down. Set `channels.email.accounts.gmail.address`: send `{"channels":{"email":{"accounts":{"gmail":{"address":"..."}}}}}` -- **not** a bare `{"address":"..."}` with `path:"channels.email.accounts.gmail"`.
- To delete, merge-patch treats `null` as removal: `{"channels":{"email":{"accounts":{"gmail":null}}}}` drops that account and leaves its siblings intact. This is true of `config.patch` / `config.apply` ONLY -- `site_admin update_config` ignores nulls and cannot delete (see below).

`1p config set <path> <value>` is the path-addressed surface; `config.patch` / `config.apply` are root-merge surfaces. Don't confuse the two.

### What the `site_admin` writer does for you (#73)

`site_admin` (update_agent / update_config / batch) is the sanctioned agent writer. It delegates persistence to Player One's shared config transaction, which also owns boot-time recovery and migrations. The transaction:

- **validates** the candidate against the schema first -- on failure the live file is untouched;
- takes a **date-stamped backup** of the current file into `config-backups/` next to `1p.json` (a ring of the last ~30) before overwriting;
- writes **atomically** (temp file + rename) under a **cross-process lock**, so a crash or a race can never leave a half-written or trailing-garbage file that crash-loops the gateway at boot;
- returns the **diff** (the changed key-paths plus a size-drop alert) in its result -- there is no separate diff tool. If the result shows `suspiciousShrink` or a `<root>` change you didn't intend, stop and inspect the backup before restarting.

Because this writer exists, direct `Write`/`Edit` -- and the workspace file tools (`workspace_write_file` / `workspace_edit_file`) -- are **blocked** on `1p.json` at the tool layer. Don't try to route around the block; use `site_admin`.

### Deleting a config key -- which writer can, and at what depth

`update_config` merges key by key, so what it can remove depends entirely on how deep the key sits. Get this wrong and the write silently achieves nothing.

**`{"<key>": null}` never deletes, at any depth.** It is ignored, not removed. The call is refused with `no_op_update` when every value you passed is null, and ignored keys come back under `skipped` when only some are. (Before 2026-08-09 it reported success for a key it never wrote, which cost a Slack teardown its whole diagnosis.)

**A key INSIDE a named sub-map -- `env.vars.FOO`, `models.providers.bar` -- can be deleted** by replacing that sub-map with `replace: true` and omitting the key. Read the current map, drop the one entry, send the rest:

```
site_admin({ action: "update_config", section: "env", replace: true,
             updates: { vars: { ...everyOtherVar } } })   // FOO omitted -> gone
```

`replace: true` exists for exactly this and is why it is dangerous: it drops every key you omit from that map, so build the value from a fresh read, never from memory.

**A direct child of the section -- `channels.slack`, `channels.email` -- cannot be deleted by `update_config` at all.** There is no section-level replace: keys of the section you leave out of `updates` are always left alone, whatever `replace` is set to. Removing a whole channel therefore needs the runtime's root merge-patch, which deletes on null:

```
runtime({ action: "config.patch", raw: "{\"channels\":{\"slack\":null}}",
          acknowledged_skills_loaded: true, baseHash: "<from config.get>" })
```

That call is owner-only and needs BOTH the acknowledgement flag and a `baseHash` matching the current snapshot, so fetch the config first.

Whichever writer you use, verify the removal in the returned diff: `changeCount: 0` with an unchanged byte count means nothing was written, no matter what the message says.

## Confirm with the operator before writing

If the operator hasn't already confirmed this specific change in this conversation:

1. State exactly which path(s) you will write and the value(s). One line: `models.providers.foo.api: openai-completions`.
2. State the restart impact ("the runtime will restart and reconnect").
3. State the failure mode ("if this is wrong, the runtime won't start and recovery needs shell on the host").
4. Get explicit `yes` with a `confirm` card -- not a casual "ok?".
5. **Only then** call `config.patch` / `1p config set` / file-edit.

Routing rule from [nano-config-safety](../nano-config-safety/SKILL.md): if the operator is not technically advanced or hasn't been directed to make this change by an admin, **do not write**. Refer them to their admin.

## Top-level section map -- load the right child skill

Before any write, find the section you are touching and `skills_load skill="<child-name>"`. **Do not** open `<stateDir>/skill-data/config-<name>/SKILL.md` with the file-reading tool -- children live in `skill-data/` and `skills_load` resolves hidden paths and attaches accumulated `NOTES.md` lessons.

| Section | Child skill | What lives there |
|---|---|---|
| `models` | `config-models` | Providers, model definitions, `models.providers.*.api` enum (the #63 case), `bedrockDiscovery`, merge/replace |
| model routing (NOT config) | `config-routing` | The Model Router: which models serve which work -- rules, chains, per-agent/surface/task/chat routes, roles. Lives in the routing store, changed via the `routing` tool / `routing.*` RPCs. The legacy `agents.defaults.model` / `agents.list[].model` keys are migrated and unread -- do not write them |
| `gateway` | `config-gateway` | `port`, `bind`, `auth.mode`, `tls`, `controlUi`, `http`, `reload`, `tailscale`, `remote`, `nodes`, `push`, `tools` |
| `agents` | `config-agents` | `agents.defaults` + `agents.list[]`: imageModel/pdfModel, identity, workspace, memorySearch, compaction, sandbox, runtime (embedded/acp/a2a), per-agent tools. Text-model choice moved to `config-routing` |
| `tools` | `config-tools` | Global `allow`/`deny`, `exec`, `web` (search/fetch), `media` (image/audio/video), `links`, `subagents`, `sandbox`, `agentToAgent`, `elevated`, `loopDetection`, `fs`, `sessions`, `message.crossContext`, `message.broadcast` |
| `channels` | `config-channels` | Per-provider channel config: telegram, discord, slack, whatsapp, signal, imessage, msteams, matrix, mattermost, irc, zalo + per-channel reply runtime (history, chunking, queue, dm/group policy) |
| `bindings` | `config-bindings` | `bindings[]` -- routing rules and ACP conversation bindings |
| `plugins` | `config-plugins` | `enabled`, `allow`/`deny`, `load.paths`, `slots` (memory, contextEngine), `entries.*.config`/`subagent`/`hooks`, `installs` |
| `secrets` | `config-secrets` | `secrets.providers` (env/file/exec), `secrets.defaults`, `secrets.resolution`, SecretRef shape contract, alias/id regex rules |
| `hooks` | `config-hooks` | Lifecycle hook mappings (`before_prompt_build`, `before_agent_start`, etc.), gmail hooks, internal hooks |
| `session`, `commands`, `messages`, `approvals` | `config-session-commands` | Session scope/reset/sendPolicy, slash commands, message envelope/queue/typing, exec approval routing |
| `skills` | `config-skills` | `skills.load.watch`, `watchDebounceMs`, and skill enable policy |
| `audio`, `talk`, `broadcast`, `tts` | `config-audio-talk` | Transcription command, Talk-mode voice, TTS providers (elevenlabs/openai/edge/microsoft), broadcast fan-out |
| `browser`, `nodeHost.browserProxy`, `media` | `config-browser` | Browser launch/CDP, profiles, SSRF policy, snapshot defaults, media preserveFilenames/ttl |
| `logging`, `diagnostics`, `cli` | `config-logging-diag` | Log levels, console style, redaction, OTel export, cacheTrace, CLI banner |
| `memory`, `mcp`, `acp` | `config-memory-mcp-acp` | Memory backend (builtin/qmd), MCP server defs, ACP dispatch + stream + backend |
| `auth` | `config-auth` | Auth profiles, failover order, billing cooldowns |
| `env`, `ui`, `web`, `canvasHost`, `discovery`, `cron`, `update`, `wizard`, `meta` | `config-misc` | All other sections: small surfaces or system-managed |

**`meta` and `wizard` are system-managed.** The runtime rewrites them on every config write. Don't touch them; the value will be overwritten and you'll only have introduced churn.

## Per-section gotchas you must read before writing

(Pulled from real failure modes. The child skill for each section has the full list.)

- **`models.providers.*`** is `.strict()`. The `api` field must be one of `openai-completions`, `openai-responses`, `openai-codex-responses`, `anthropic-messages`, `google-generative-ai`, `github-copilot`, `bedrock-converse-stream`, `ollama`. Every model in `models[]` is also `.strict()` -- you can set `{id, name, api, reasoning, input, cost, contextWindow, maxTokens, headers, compat}` and **nothing else**. Adding `output` (the #63 case), `description`, `tags`, etc. fails the load.
- **`gateway.bind: "custom"`** requires `gateway.customBindHost`. Together. Without the host, the runtime has nothing to bind to. Both go in one batch.
- **`gateway.auth.mode`** changes can lock you out. If you set `"token"` without a working token, or `"trusted-proxy"` without a trustedProxies list, you can no longer authenticate to the runtime. Confirm the auth path works before the restart.
- **`agents.list[].id`** must remain stable. Bindings, approvals, session routing, and the dashboard all key off it. Renaming is a major migration, not a config edit.
- **`channels.<provider>.token`** -- always a native vault reference, never a raw string. Capture it with a `secret` field with `persist` in a `form` card and write only the returned reference; external ENV/file adapters are an explicit operator choice, not the default.
- **`tools.elevated.enabled: true`** without a narrow `tools.elevated.allowFrom` exposes elevated actions to any sender in the channel. Pair them.
- **`bindings[]`** -- agent id must exist in `agents.list[]`. Otherwise routing silently fails at runtime (the binding loads but matches go to a non-existent agent).
- **`plugins.entries.<id>.enabled: true`** requires the plugin to be installed (see `plugins.installs.<id>`). Enabling an uninstalled plugin fails on load.

The full per-section gotcha list lives in each child skill.

## After a write

1. If you used `config.patch` RPC -- the runtime already validated and applied. Done.
2. If you used `1p config set` -- the CLI already validated. Done.
3. If you direct-edited the file -- run `1p config validate --json` IMMEDIATELY. If `ok` is false, revert your edit before any restart.
4. State to the operator: "Wrote `<path>`. Runtime is restarting -- if your UI shows reconnecting for more than ~60s, ping me to roll back."

## Source of truth

If this skill or its children disagree with the actual schema, the schema wins. Authoritative sources, in order of preference:

- [player-one/src/config/zod-schema.ts](../../../player-one/src/config/zod-schema.ts) -- root schema + sections that don't have their own file
- [player-one/src/config/zod-schema.core.ts](../../../player-one/src/config/zod-schema.core.ts) -- models, secrets, SecretRef, queue/typing/reply enums, TTS, human delay, broadcast, media understanding, links
- [player-one/src/config/zod-schema.agents.ts](../../../player-one/src/config/zod-schema.agents.ts) -- agents, audio, bindings, broadcast
- [player-one/src/config/zod-schema.providers.ts](../../../player-one/src/config/zod-schema.providers.ts) -- channels
- [player-one/src/config/zod-schema.session.ts](../../../player-one/src/config/zod-schema.session.ts) -- session, commands, messages, session.sendPolicy
- [player-one/src/config/zod-schema.hooks.ts](../../../player-one/src/config/zod-schema.hooks.ts) -- hooks, gmail hooks, internal hooks
- [player-one/src/config/zod-schema.approvals.ts](../../../player-one/src/config/zod-schema.approvals.ts) -- approvals
- [player-one/src/config/zod-schema.agent-runtime.ts](../../../player-one/src/config/zod-schema.agent-runtime.ts) -- tools, agent runtime, heartbeat
- [player-one/src/config/types.player-one.ts](../../../player-one/src/config/types.player-one.ts) -- root TypeScript type with the 35 top-level sections
- [player-one/src/config/schema.help.ts](../../../player-one/src/config/schema.help.ts) -- per-field human-readable help (1639 entries)
- [player-one/docs/gateway/configuration.md](../../../player-one/docs/gateway/configuration.md) -- hot reload and `config.patch`/`config.apply` RPC docs

## Recovery -- if it's already broken

If the runtime is in CrashLoopBackOff because of a bad config write you just made:

1. You probably cannot fix it through Player One -- Player One is no longer running.
2. Tell the operator: "The write failed validation and the runtime won't start. Recovery needs shell access to the box: `ssh <host>` then edit `1p.json` and revert your last edit, then restart the runtime."
3. For k8s tenants: see the `k8s-tenant-fixes` skill's "fix-pod" PVC mount procedure.
4. After recovery, identify what went wrong -- the runtime logs print the failing path verbatim.

Do not retry the write. Find what the schema rejected first.

### Trailing-garbage corruption -- specific recovery

If the boot log shows `SyntaxError: Unexpected non-whitespace character after JSON at position <N>`, the file's first N bytes are valid and there's residue past the close. **Current Player One boot recovery handles this under the shared config lock** -- it validates the repair candidate, atomically rewrites the root, and archives the corrupt original under `config-backups/<ts>.bak.json` before migrations or plugin discovery run. For older images or to recover manually, from a container that has a read-write mount of the state dir:

1. Copy the broken file aside: `cp -a 1p.json 1p.json.corrupt.<ts>`. Never delete it -- you may need it.
2. Find the last root-closing brace at column 0: `grep -n '^}' 1p.json | head -1`. Take that line number L.
3. `head -n L 1p.json | node -e 'let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>JSON.parse(d))'` -- if it parses without throwing, the head-L truncation is the recovery candidate.
4. `head -n L 1p.json > 1p.json.fix && mv 1p.json.fix 1p.json`. Fix ownership (`chown 1000:1000`) and mode (`chmod 600`).
5. Restart the player-one container (delete the pod for k8s). The runtime will boot and re-run any in-flight migrations.

The recovered file is the last consistent snapshot before the bad partial write. Any keys that existed *only* in the post-corruption tail are now gone -- if the operator was mid-edit, they may need to redo it.

After recovery, look at the `.bak`/`.backup-*` files in the state dir (and in `config-backups/` since v0.2.29) for prior good snapshots if the recovered file is missing sections the operator expects.
