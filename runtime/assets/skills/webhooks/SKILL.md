---
name: webhooks
description: "Inbound HTTP webhooks: minting a URL an external service (GitHub, CI, monitoring, a form) can POST to so it messages someone or runs an agent turn, with the `webhook` tool to create, list and revoke, plus auth and debugging delivery. Watching a file or polling an API is `watchers`."
tags: [payload, endpoint, mappings, transforms, hooks]
metadata:
  player-one:
    emoji: "🪝"
tier: deferred
disable-model-invocation: true
---

# Webhooks Skill

Manage inbound HTTP webhooks that let external services (GitHub, CI, monitoring, etc.) trigger agent actions in Arc.

**A run reporting back to this chat** (a test runner, a build, any long command elsewhere telling you how it ended) is not a webhook you make: load `run_notice`, which mints a one-use URL bound to this chat and needs no hooks set up. It gives you the path of a private file holding the URL (on this installation, or on the paired computer for a paired coding harness) plus a non-secret `ref` (`run_notice:{<id>}`), never the URL: hand local runs the path, pipe `< path` into `ssh` for another host, or pass `ref` in `env` (never in `command`) for `exec` on a macOS or Linux paired computer (`host: "node"`, POSIX shell), and never read or print the file.

## The fast path: the `webhook` tool (use this first)

When someone asks for an inbound webhook -- "give me a URL I can POST to that
messages me" / "...that runs a turn on the payload" -- **use the `webhook` tool.
Do NOT hand-edit `hooks.mappings` for this.** One call mints a persistent endpoint
and returns the live URL.

```
webhook  action: "create"
  kind:   "notify"        // render a message + deliver to a channel (no LLM)
                          // or "agent_turn" — run one isolated agent turn on the POST body
  target: {
    channel: "telegram",  // a CONFIGURED channel (free-form recipients are rejected)
    to:      "<chat/recipient id>",
    messageTemplate: "{{payload.text}}"   // notify: what to send; supports {{payload.*}}, {{headers.*}}
  }
  // name?      omit it to get an unguessable path-as-secret URL (recommended)
  // ipAllowlist?, expiresMs?
```

Returns `{ ok, name, url, kind, auth, warning }` -- hand the user the `url` exactly as returned (`<public>/webhooks/<name>`). A `POST` of `{"text":"..."}` to it delivers the text (notify) or runs a turn (agent_turn). Manage with `webhook action:"list"` and `webhook action:"revoke" id:"whk_..."`.

`warning` says the URL is the endpoint's only credential: there is no signing secret, so anyone who has the URL can trigger it. Pass it on to the user with the URL. When you chose the `name`, the warning also says the URL can be guessed, because a readable name like `orders` is the whole secret; prefer omitting the name unless a provider needs a fixed path.

> **Give out `/webhooks/...`, never `/hooks/...`.** Both prefixes reach the same
> endpoints on the gateway, but only `/webhooks` is routed to it by tenant ingress:
> on Kubernetes tenants `/hooks/...` falls through to the UI and answers `405`. The
> tool already returns the right one, so pass `url` through unchanged rather than
> rebuilding it. `hooks.path` stays the gateway's own setting and is unaffected.

Notes:
- Requires `PLAYER_ONE_PUBLIC_URL` on the runtime; otherwise `feature_unavailable`.
- The target must resolve to an already-configured channel/account -- the abuse
  guard rejects free-form recipients. Default auth is `path` (the random name is
  the secret). For signed providers, use a persistent Flowdown webhook with a
  native `signingSecretRef`; its trusted runtime verifier holds the secret.

**When to use config `hooks.mappings` (the rest of this skill) instead of the tool:**
- Operator-declared hooks that should live in `1p.json` as part of the tenant
  config (e.g. a standing GitHub integration), not minted on demand.
- You need a JavaScript transform module, or the `wake`/`agent` built-in endpoints.

Both land in the same unified registry and are served at `/webhooks/<name>` (and at
`hooks.path`, default `/hooks`, which is gateway-internal); the tool is the
on-demand agent path, config mappings are the declarative operator path.

> ⚠️ **The config `hooks.mappings` path below writes `1p.json`.** Before any
> such edit, **load the `config-safety` skill first** (`skills_load config-safety`)
> and write ONLY through the sanctioned path -- the `gateway` tool's config patch /
> site-admin writer, which validates the candidate config against the strict schema
> before committing (atomic write + backup). Never hand-edit the file: a bad write
> crash-loops the gateway. (The `webhook` tool path above does not touch config, so
> it needs no gate.)

## Architecture Overview

```
External service (e.g. GitHub)
    → HTTPS POST to <your-domain>/webhooks/<name>
    → Reverse proxy (Traefik/Caddy/Cloudflare)
    → Arc gateway (port 18789)
    → Hook auth check (Bearer token)
    → Mapping resolution (match path/source → action)
    → Agent run or system event
    → Optional delivery to chat channel
```

## Prerequisites

- Gateway running and reachable via HTTPS (e.g. behind Traefik/Caddy/Cloudflare)
- A dedicated hook token in Arc's Vault -- `oc_vault generate` mints one (see Quick Setup). Never reuse the runtime auth token.

---

## Quick Setup

### 1. Enable hooks

Generate the token yourself -- do not ask the user to invent one:

```
oc_vault({
  action: "generate", name: "hooks-shared", kind: "api-key",
  description: "Bearer token for the inbound webhook endpoint",
  reveal: true
})
```

The receipt carries the item `ref` for config and, because `reveal` was requested, the value exactly once -- hand it to the user in your reply, because external callers authenticate with it and the vault never shows it again. Omit `reveal` while no external caller needs the value; re-running with the same name later rotates the token in place and keeps the ref valid, so reveal at rotation when one does.

Patch config with the returned `ref`:

```
gateway({ action: "config.patch", raw: JSON.stringify({
  hooks: {
    enabled: true,
    token: <ref from the generate receipt>,
    path: "/hooks",
    defaultSessionKey: "hook:ingress",
    allowRequestSessionKey: false,
    allowedSessionKeyPrefixes: ["hook:"],
    allowedAgentIds: ["main"]
  }
}) })
```

**Alternative -- user-supplied token.** When the user wants to choose the token themselves, capture it with a `secret` field in a `form` card (`persist: { name: "hooks-shared", default: true }`) and patch the answer's native reference the same way. Never ask them to paste a secret into chat.

### 2. Test the endpoint

The generating agent owns the vault item, so it can test immediately: load `vault-use` and run `player-one-vault curl` with the item's literal reference in the bearer header. A successful wake returns `200` and triggers the main session.

---

## Endpoints

### POST /webhooks/wake

Injects a system event into the main session.

```json
{ "text": "Something happened", "mode": "now" }
```

| Field | Required | Description |
|-------|----------|-------------|
| `text` | yes | Event description the agent sees |
| `mode` | no | `"now"` (default) = immediate heartbeat; `"next-sentry"` = wait for next periodic check |

### POST /webhooks/agent

Runs an isolated agent turn.

```json
{
  "message": "Process this event",
  "name": "GitHub",
  "agentId": "main",
  "wakeMode": "now",
  "deliver": true,
  "channel": "telegram",
  "to": "12345678",
  "model": "anthropic/claude-haiku-4-5-20251001",
  "timeoutSeconds": 120
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `message` | yes | Prompt/message for the agent |
| `name` | no | Human label (e.g. "GitHub") — prefixes session summaries |
| `agentId` | no | Route to specific agent (must be in `allowedAgentIds`) |
| `sessionKey` | no | Session key (rejected unless `allowRequestSessionKey: true`) |
| `wakeMode` | no | `"now"` or `"next-sentry"` |
| `deliver` | no | Send response to chat channel (default `true`) |
| `channel` | no | `last`, `telegram`, `whatsapp`, `discord`, `slack`, `signal`, etc. |
| `to` | no | Recipient ID (phone, chat ID, channel ID) |
| `model` | no | Model override (e.g. `anthropic/claude-haiku-4-5-20251001`) |
| `thinking` | no | Thinking level: `low`, `medium`, `high` |
| `timeoutSeconds` | no | Max run duration |

### POST /webhooks/\<name\> (mapped)

Custom named endpoints resolved via `hooks.mappings`. See Mappings section below.

---

## Auth

Every request **must** include the hook token:

- `Authorization: Bearer <token>` (recommended)
- `x-player-one-token: <token>` (alternative)
- Query-string tokens (`?token=...`) are **rejected** (returns `400`)

These are caller-side protocol details. Agents use only the native vault reference or its `vault:{item-id}` command form, never the token itself.

**Security:**
- `401` on auth failure
- `429` after repeated failures from the same IP (rate-limited, check `Retry-After`)
- All hook payloads are treated as **untrusted** and wrapped with safety boundaries by default

---

## Mappings

Mappings let you create named endpoints that transform arbitrary payloads into `wake` or `agent` actions.

### Config structure

```json5
{
  hooks: {
    enabled: true,
    token: { source: "vault", provider: "player-one", id: "<item-id>" },
    // transformsDir defaults to `<State dir>/hooks/transforms`; only set it to a
    // path RELATIVE to that root -- an absolute path or a `~` is rejected or
    // taken literally, it is never expanded.
    mappings: [
      {
        match: { path: "github" },        // matches POST /webhooks/github
        action: "agent",                   // "agent" or "wake"
        name: "GitHub",                    // label in session summaries
        agentId: "main",
        wakeMode: "now",
        deliver: true,
        channel: "telegram",
        model: "anthropic/claude-haiku-4-5-20251001",
        // Option A: template (simple)
        messageTemplate: "GitHub event: {{action}} on {{repository.full_name}}",
        // Option B: transform module (complex)
        transform: { module: "github.js" }
      }
    ]
  }
}
```

### Match options

| Field | Description |
|-------|-------------|
| `match.path` | Sub-path after the prefix (e.g. `"github"` matches `/webhooks/github`) |
| `match.source` | Match a field in the payload body for generic routing |

### Templates

Templates use `{{field.path}}` syntax to extract values from the incoming JSON payload:

```
"messageTemplate": "PR {{pull_request.number}} {{action}} by {{sender.login}} in {{repository.full_name}}"
```

### Transform modules

For complex payload processing, use a JS module:

```json5
transform: { module: "github.js" }  // resolved relative to hooks.transformsDir
```

The module exports a function that receives the raw payload and returns a hook action:

```javascript
// <State dir>/hooks/transforms/github.js
export default function transform(payload, headers) {
  const event = headers['x-github-event'];
  
  if (event === 'workflow_run') {
    const { workflow_run, repository } = payload;
    const status = workflow_run.conclusion === 'success' ? '✅' : '❌';
    return {
      action: 'agent',
      message: `${status} Workflow "${workflow_run.name}" ${workflow_run.conclusion} on ${repository.full_name} (branch: ${workflow_run.head_branch})`,
      name: 'GitHub CI',
    };
  }
  
  if (event === 'push') {
    const commits = payload.commits || [];
    return {
      action: 'wake',
      text: `Push to ${payload.repository.full_name}/${payload.ref}: ${commits.length} commit(s) by ${payload.pusher.name}`,
    };
  }
  
  // Return null to skip/ignore unhandled events
  return null;
}
```

**Transform constraints:**
- `transform.module` must be a relative path
- Must resolve within `hooks.transformsDir` (traversal/escape is rejected)
- TS transforms require `bun` or `tsx` at runtime; prefer precompiled `.js`

### Mapping options reference

| Field | Description |
|-------|-------------|
| `match` | `{ path?, source? }` — how to match incoming requests |
| `action` | `"wake"` or `"agent"` |
| `name` | Human label for the hook |
| `agentId` | Route to specific agent |
| `sessionKey` | Fixed session key for agent runs |
| `wakeMode` | `"now"` or `"next-sentry"` |
| `deliver` | Send response to chat (default `true` for agent action) |
| `channel` | Target channel for delivery |
| `to` | Recipient for delivery |
| `model` | Model override |
| `thinking` | Thinking level override |
| `timeoutSeconds` | Max agent run duration |
| `messageTemplate` | Template string with `{{field}}` placeholders |
| `transform` | `{ module: "file.js" }` — custom transform |
| `allowUnsafeExternalContent` | Skip safety wrapper (dangerous; trusted sources only) |

---

## GitHub Webhook Setup

### Step 1: Enable hooks (see Quick Setup above)

### Step 2: Create transform (recommended for GitHub)

```bash
mkdir -p "${PLAYER_ONE_STATE_DIR:-$HOME/.1p}/hooks/transforms"
```

Write `<State dir>/hooks/transforms/github.js` (the State directory is in your system prompt):

```javascript
export default function transform(payload, headers) {
  const event = headers['x-github-event'] || '';

  // Workflow runs (CI)
  if (event === 'workflow_run' && payload.action === 'completed') {
    const run = payload.workflow_run;
    const icon = run.conclusion === 'success' ? '✅' : '❌';
    return {
      action: 'wake',
      text: `${icon} **${run.name}** ${run.conclusion} on \`${payload.repository.full_name}\` (${run.head_branch})`,
      mode: 'now',
    };
  }

  // Pull request events
  if (event === 'pull_request') {
    const pr = payload.pull_request;
    const action = payload.action; // opened, closed, merged, etc.
    return {
      action: 'wake',
      text: `🔀 PR #${pr.number} "${pr.title}" ${action} by ${pr.user.login} in \`${payload.repository.full_name}\``,
      mode: 'next-sentry',
    };
  }

  // Issue events
  if (event === 'issues') {
    const issue = payload.issue;
    return {
      action: 'wake',
      text: `📋 Issue #${issue.number} "${issue.title}" ${payload.action} by ${payload.sender.login} in \`${payload.repository.full_name}\``,
      mode: 'next-sentry',
    };
  }

  // Ignore other events
  return null;
}
```

### Step 3: Add mapping to config

```
gateway({ action: "config.patch", raw: JSON.stringify({
  hooks: { mappings: [
    {
      match: { path: "github" },
      action: "wake",
      name: "GitHub",
      transform: { module: "github.js" }
    }
  ] }
}) })
```

No `transformsDir` patch is needed -- `<State dir>/hooks/transforms` is already the default, and
`transform.module` is resolved relative to it. Only set `hooks.transformsDir` to put the modules in a
SUBDIRECTORY of that root, and give it as a relative path.

### Step 4: Configure the GitHub repo

In the GitHub repo settings → Webhooks → Add webhook:

| Field | Value |
|-------|-------|
| Payload URL | `https://<your-domain>/webhooks/github` |
| Content type | `application/json` |
| Secret | *(leave blank — auth is via the token header, see below)* |
| Events | Choose: Workflow runs, Pull requests, Issues (or "Send me everything") |

**Important:** GitHub's built-in webhook secret uses HMAC-SHA256 signatures (`X-Hub-Signature-256`), which is a different mechanism from Arc's Bearer token auth. You have two options:

**Option A — Custom header (simplest):**
GitHub webhooks don't support custom `Authorization` headers natively. An operator may configure a separate trusted proxy that adds the bearer header, but the token must remain outside agent commands and model context.

**Option B — Runtime-owned HMAC validation:**
Use a persistent Flowdown webhook trigger with `signingSecretRef`, then ask for its integration principal (the `vaultPrincipalId` that `flow_triggers_list` shows) to use that vault item with `oc_vault` `access_request` (`principalType: "integration"`, `access: "use"`). The operator's approval grants it; never grant it yourself. The runtime verifies the raw request before the payload reaches the transform or agent. Transform modules must never read ENV, files or vault values. Load `flow-webhooks` for the declaration and `heal-vault-migration` when converting an existing transform.

**Option C — Token in URL path (if supported by your proxy):**
Some setups pass the token as part of the path, but Arc explicitly rejects query-string tokens. This option requires proxy rewriting.

### Step 5: Test

Push a commit or trigger a workflow run. Check:
1. GitHub webhook delivery shows `200` response
2. Your main session receives the system event (`action: "wake"`). An agent run with `deliver: false` sends it nothing when it succeeds; when it fails, its agent's main session gets a notice
3. If `deliver: true`, the notification appears in your chat channel

---

## Presets

Arc includes a built-in Gmail preset:

```json5
{ hooks: { presets: ["gmail"] } }
```

This enables the Gmail mapping automatically. See the [Gmail Pub/Sub docs](/automation/gmail-pubsub) for the full setup.

---

## Security Checklist

- [ ] **Strong token** — `oc_vault generate` defaults to 32 characters; raise `length` if the caller allows it. User-supplied tokens come in through a `form` card, never chat
- [ ] **Dedicated token** — do NOT reuse the runtime auth token
- [ ] **HTTPS only** — never expose hooks over plain HTTP
- [ ] **Restrict agent routing** — set `allowedAgentIds` to limit which agents can be targeted
- [ ] **Disable session key overrides** — keep `allowRequestSessionKey: false` unless needed
- [ ] **Restrict session key prefixes** — if overrides enabled, set `allowedSessionKeyPrefixes: ["hook:"]`
- [ ] **Keep behind proxy** — hooks should be behind Traefik/Caddy/Cloudflare, not exposed directly
- [ ] **Validate signatures** — use the runtime-owned HMAC verifier; transforms never receive signing secrets
- [ ] **Don't trust content** — payloads are wrapped with safety boundaries by default; only set `allowUnsafeExternalContent: true` for fully trusted internal sources

---

## Config Reference

```json5
{
  hooks: {
    // HTTP webhook endpoint (external triggers)
    enabled: false,                          // Enable/disable the /hooks endpoint
    token: { source: "vault", provider: "player-one", id: "<item-id>" }, // Required native vault ref
    path: "/hooks",                          // Base path (default: /hooks)
    defaultSessionKey: "hook:ingress",       // Default session key for agent runs
    allowRequestSessionKey: false,           // Allow callers to set sessionKey (default: false)
    allowedSessionKeyPrefixes: ["hook:"],    // Restrict sessionKey values
    allowedAgentIds: ["main"],               // Restrict agentId routing (* = allow all, [] = deny all)
    // transformsDir: "github",              // Optional SUBDIR for JS/TS transform modules,
                                             // relative to `<State dir>/hooks/transforms`, which is
                                             // the default root. Never absolute, never `~`.
    presets: [],                             // Built-in mappings: ["gmail"]
    mappings: [],                            // Custom mapping array (see Mappings section)

    // Internal hooks (event-driven, NOT HTTP webhooks)
    internal: {
      enabled: true,
      entries: {
        "session-memory": { enabled: true },
        "command-logger": { enabled: false },
        "boot-md": { enabled: false },
        "bootstrap-extra-files": { enabled: false },
      }
    }
  }
}
```

---

## Response Codes

| Code | Meaning |
|------|---------|
| `200` | Success (wake delivered, agent run accepted) |
| `400` | Invalid payload or query-string token attempted |
| `401` | Auth failure (missing or wrong token) |
| `413` | Payload too large |
| `429` | Rate limited after repeated auth failures (check `Retry-After` header) |

---

## Debugging

### Check if hooks are enabled

```
gateway({ action: "config.get", path: "hooks" })
```

`Config path not found: hooks` means the section was never configured -- hooks are simply disabled, not broken. Proceed to Quick Setup.

### Test wake endpoint locally

Use an operator-owned client or `player-one-vault curl -H 'Authorization: Bearer vault:{item-id}' ...`. Do not copy the hook token into shell history, logs or model context.

### Check runtime logs for hook activity

Use `logs_query`. The ingress logs every call under the `[runtime
webhook]` tag: `ingress mounted at ...` at boot, then per-call
`publishEvent failed`, `fire failed` or `subscription lookup failed`
when a hook arrives but goes nowhere. Silence across the delivery
window means the request never reached the runtime, so check the
sender's own delivery record and any reverse proxy in front.

### Verify GitHub delivery

In GitHub repo → Settings → Webhooks → Recent Deliveries. Check response code and body.

---

## Common Patterns

### CI notifications (wake — lightweight)

Use `action: "wake"` for simple notifications that don't need an agent response:

```json5
{
  match: { path: "ci" },
  action: "wake",
  name: "CI",
  messageTemplate: "{{status}} Build {{build.number}} {{build.status}} for {{repo}}"
}
```

### Intelligent processing (agent — heavier)

Use `action: "agent"` when the webhook payload needs analysis or a response:

```json5
{
  match: { path: "sentry" },
  action: "agent",
  name: "Sentry",
  agentId: "main",
  model: "anthropic/claude-haiku-4-5-20251001",
  deliver: true,
  channel: "telegram",
  messageTemplate: "New Sentry alert: {{event.title}} in {{project.name}}. Error: {{event.message}}. Analyze this error and suggest a fix."
}
```

### Multi-source generic endpoint

Use `match.source` for a single `/webhooks/ingest` endpoint that routes by payload field:

```json5
{
  mappings: [
    { match: { path: "ingest", source: "github" }, action: "wake", name: "GitHub", ... },
    { match: { path: "ingest", source: "sentry" }, action: "agent", name: "Sentry", ... },
  ]
}
```

---

## Important Notes

- **Internal hooks ≠ HTTP webhooks.** The `hooks.internal` config controls event-driven hooks (session-memory, command-logger, etc.). The `hooks.enabled` / `hooks.token` / `hooks.mappings` config controls the HTTP webhook endpoint. They coexist independently.
- **Payloads are untrusted by default.** Arc wraps external content with safety boundaries. Only disable this (`allowUnsafeExternalContent: true`) for fully trusted internal sources.
- **Transform modules must stay in `transformsDir`.** Absolute paths and directory traversal are rejected.
- **TS transforms need a loader.** Use `bun` or `tsx` at runtime, or precompile to `.js`.
- **Use a cheap model for webhook processing.** Haiku or similar is usually sufficient for parsing CI notifications.
