---
name: config-hooks
description: "Writing to `hooks.*` -- channel/event hook mappings (wake/agent actions), Gmail push hooks, and internal hooks (typed handlers loaded from disk). Read before wiring an inbound webhook, adding a Gmail push subscription, or registering a custom hook module."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F9F2"
disable-model-invocation: true
---

# `hooks.*` -- inbound event mappings

Schema: [openclaw/src/config/zod-schema.hooks.ts](../../../openclaw/src/config/zod-schema.hooks.ts). Root `HooksConfig` type is in [openclaw/src/config/types.hooks.ts](../../../openclaw/src/config/types.hooks.ts).

`hooks.*` contains three distinct subsystems:

1. **Channel/event hook mappings** -- top-level entries that map an inbound event (matched on `path` + `source`) to a `wake` or `agent` action.
2. **`hooks.gmail`** -- Gmail push notification subscription (`HooksGmailSchema`).
3. **`hooks.internal`** -- typed handler modules loaded from disk (`InternalHooksSchema`).

## Hook mapping (`HookMappingSchema`)

Strict object. Top-level keys allowed:

```jsonc
{
  "id": "optional-stable-id",
  "match": {                     // optional
    "path": "/some/inbound/path",
    "source": "external-service-id"
  },
  "action": "wake",              // "wake" | "agent"
  "wakeMode": "now",             // "now" | "next-heartbeat"
  "name": "...",
  "agentId": "main",             // for action: "agent"
  "sessionKey": "...",           // sensitive
  "messageTemplate": "...",
  "textTemplate": "...",
  "deliver": true,
  "allowUnsafeExternalContent": false,  // DANGEROUS -- inline external content into prompts
  "channel": "telegram",         // see channel enum below
  "to": "555000123",
  "model": "openai/gpt-5.4",
  "thinking": "medium",
  "timeoutSeconds": 30,
  "transform": {
    "module": "transforms/my-transform.js",  // SAFE relative path only
    "export": "default"
  }
}
```

### `channel` enum (closed)

```
last | whatsapp | telegram | discord | irc | slack | signal | imessage | msteams
```

`last` means "respond on the channel the trigger came in on".

### `action` enum

```
wake     -- nudge an existing agent's session
agent    -- spawn or message an agent inline
```

### `wakeMode` enum

```
now              -- immediate wake
next-heartbeat   -- wait for next scheduled heartbeat
```

### `transform.module` -- safe relative path only

`isSafeRelativeModulePath` enforces:
- Not absolute (no `/...`).
- No `~` prefix.
- No `:` (rejects `file:`, `C:`, etc.).
- No `..` parts (no traversal).

Path is resolved relative to a configured base dir, then dynamically imported. **Always relative, always safe** -- the schema will reject anything else at load time.

### `allowUnsafeExternalContent: true`

This injects raw external payload content (webhook body, email body, etc.) into the agent's prompt. **Prompt-injection risk.** Only set true for fully trusted sources.

## `hooks.gmail`

Gmail push notification config.

```
hooks.gmail.account
hooks.gmail.label
hooks.gmail.topic                       -- Pub/Sub topic name
hooks.gmail.subscription                -- Pub/Sub subscription name
hooks.gmail.pushToken                   -- SENSITIVE; SecretRef preferred
hooks.gmail.hookUrl                     -- public URL for push delivery
hooks.gmail.includeBody                 -- include email body in event payload
hooks.gmail.maxBytes
hooks.gmail.renewEveryMinutes
hooks.gmail.allowUnsafeExternalContent  -- same prompt-injection risk as above
hooks.gmail.serve.{bind,port,path}      -- if the gateway hosts the receiver
hooks.gmail.tailscale.mode              -- "off" | "serve" | "funnel"
hooks.gmail.tailscale.path
hooks.gmail.tailscale.target
hooks.gmail.model                       -- override model for hook-triggered runs
hooks.gmail.thinking                    -- "off" | "minimal" | "low" | "medium" | "high"
```

`pushToken` -- always SecretRef. Inlining gives plaintext storage.

## `hooks.internal` (typed handlers)

```jsonc
{
  "hooks": {
    "internal": {
      "enabled": true,
      "handlers": [
        { "event": "before_prompt_build", "module": "internal/inject-bootstrap.js", "export": "default" }
      ],
      "entries": {
        "<hook-id>": {
          "enabled": true,
          "env": { "DEBUG": "1" }
          // additional keys allowed (passthrough)
        }
      },
      "load": { "extraDirs": ["/abs/path/to/extra/internal-hooks"] },
      "installs": { /* InstallRecord per hook id */ }
    }
  }
}
```

`InternalHookHandlerSchema` is strict. `event` is a free-form string keying into the platform's typed-hook surface (`before_prompt_build`, `before_agent_start`, etc.).

`entries.<id>` uses `.passthrough()` for the inner config so handler-defined keys are accepted without schema churn.

`load.extraDirs` and `installs` come from `openclaw hooks install` / similar CLI ops.

## `approvals.exec` (related)

Schema: [openclaw/src/config/zod-schema.approvals.ts](../../../openclaw/src/config/zod-schema.approvals.ts). Approvals route exec approval prompts to channels outside the origin session.

```
approvals.exec.enabled (default: false)
approvals.exec.mode -- "session" | "targets" | "both"
approvals.exec.agentFilter[]        -- agent IDs eligible for forwarding
approvals.exec.sessionFilter[]      -- session-key substring/regex patterns
approvals.exec.targets[]            -- explicit destinations
approvals.exec.targets[].channel    -- non-empty
approvals.exec.targets[].to         -- non-empty
approvals.exec.targets[].accountId
approvals.exec.targets[].threadId   -- string or number
```

Each target is strict. Keep `agentFilter` narrow so approvals don't fan out to unrelated channels.

## Common writes

### Set up a webhook that wakes an agent

```bash
openclaw config set hooks '[
  {"id":"stripe-cleared","match":{"path":"/hooks/stripe","source":"stripe"},"action":"wake","wakeMode":"now","agentId":"main","channel":"telegram","to":"555000123","textTemplate":"Charge cleared: {amount}"}
]' --strict-json --dry-run
```

### Gmail push subscription

```bash
openclaw config set --batch-json '[
  {"path":"hooks.gmail.account","value":"alerts@example.com"},
  {"path":"hooks.gmail.label","value":"alerts"},
  {"path":"hooks.gmail.topic","value":"projects/foo/topics/openclaw-gmail"},
  {"path":"hooks.gmail.subscription","value":"projects/foo/subscriptions/openclaw-gmail-sub"},
  {"path":"hooks.gmail.pushToken","ref":{"source":"env","provider":"default","id":"GMAIL_PUSH_TOKEN"}}
]' --dry-run
```

### Forward exec approvals to a Slack channel

```bash
openclaw config set --batch-json '[
  {"path":"approvals.exec.enabled","value":true},
  {"path":"approvals.exec.mode","value":"targets"},
  {"path":"approvals.exec.targets","value":[{"channel":"slack","to":"C0123456789"}]}
]' --strict-json --dry-run
```

## Failure modes

- **`transform.module` absolute or `..`.** Rejected at load. Use a relative path inside the configured base dir.
- **Channel id outside the enum.** A hook mapping for `channel: "matrix"` fails (extension channels aren't in the closed enum). For non-listed channels, use `last` and let the surface inference work, or design the trigger via internal hooks.
- **`allowUnsafeExternalContent: true` from an untrusted source.** Prompt injection. Don't enable unless the source is genuinely controlled.
- **Gmail `hookUrl` not reachable.** Schema accepts any string; load passes. Runtime push notifications then fail silently. Verify the URL is reachable from Google's Pub/Sub.
