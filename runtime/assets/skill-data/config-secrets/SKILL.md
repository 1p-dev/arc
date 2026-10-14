---
name: config-secrets
description: "Writing native Player One vault references and operator-managed external secret providers into config. Covers the `{source:vault,provider:player-one,id}` contract used by channel tokens and plugin secrets, plus legacy/external env, file and exec adapters. Read before writing any SecretRef or configuring `secrets.*`."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F511"
disable-model-invocation: true
---

# Native vault references and `secrets.*`

## Provider API keys use the provider connector

Do not write `models.providers.*.apiKey`. The `providers` tool stores an LLM or image
provider key in the encrypted Player One vault and writes the native reference into its
auth profile. Use this skill for other config fields that accept SecretRef.

## The SecretRef shape (used everywhere)

Anywhere a non-provider config field accepts a secret (`channels.discord.token`, `gateway.auth.token`, `plugins.entries.*.apiKey`, `hooks.gmail.pushToken`, etc.), prefer a native Player One vault reference:

```jsonc
// encrypted Player One vault
{ "source": "vault", "provider": "player-one", "id": "vault-item-id" }

// operator-managed external sources, retained as adapters
{ "source": "env", "provider": "default", "id": "OPENAI_API_KEY" }

// file source (absolute JSON pointer, or "value" for singleValue providers)
{ "source": "file", "provider": "vaultfile", "id": "/providers/openai/apiKey" }

// exec source
{ "source": "exec", "provider": "vault", "id": "openai/api-key" }
```

`SecretRefSchema` is a discriminated union on `source`. Each variant is `.strict()`.

### Id regex rules (load-failure-on-violation)

- **Native vault ref:** `source` is `vault`, `provider` is exactly `player-one`, and `id` is the non-empty vault item ID (max 128 characters).
- **External adapter `provider`:** `/^[a-z][a-z0-9_-]{0,63}$/`. Example: `default`. Wrong format = load fail.
- **`env.id`**: `/^[A-Z][A-Z0-9_]{0,127}$/`. Example: `OPENAI_API_KEY`. Lowercase, dashes, or leading digit = load fail.
- **`file.id`**: absolute JSON pointer (e.g. `/providers/openai/apiKey`) OR the literal string `"value"` for `mode: "singleValue"` providers.
- **`exec.id`**: provider-defined; validated by the exec provider's contract.

## `secrets.providers.<alias>` -- external adapters

Native Player One vault references need no `secrets.providers` entry. Define one of the
following adapters only when the operator deliberately keeps the source in an
external environment, mounted file or secret-manager command. Do not use them as a
new local plaintext store.

`<alias>` must match `/^[a-z][a-z0-9_-]{0,63}$/`. Pick stable aliases (`default`, `vault`, `prod`, ...).

### `env` provider

```jsonc
"secrets.providers.default": {
  "source": "env",
  "allowlist": ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]   // optional, max 256, must match env id regex
}
```

`allowlist` (optional) restricts which env vars this provider can serve. Omit for full env access.

### `file` provider

```jsonc
"secrets.providers.vaultfile": {
  "source": "file",
  "path": "/etc/player-one/secrets.json",     // REQUIRED, non-empty
  "mode": "json",                            // "singleValue" | "json" (default json)
  "timeoutMs": 5000,                         // optional, 1..120000
  "maxBytes": 1048576                        // optional, 1..20MB
}
```

- `mode: "json"` -- the file is a JSON document, refs use JSON pointers (e.g. `/providers/openai/apiKey`).
- `mode: "singleValue"` -- the file is a single secret; refs use the literal id `"value"`.

### `exec` provider (most dangerous, most validated)

```jsonc
"secrets.providers.vault": {
  "source": "exec",
  "command": "/usr/local/bin/player-one-vault",  // REQUIRED, absolute path, validated safe
  "args": ["read", "openai/api-key"],          // optional, max 128 entries, each max 1024 chars
  "timeoutMs": 5000,                           // 1..120000
  "noOutputTimeoutMs": 3000,                   // 1..120000
  "maxOutputBytes": 65536,                     // 1..20MB
  "jsonOnly": true,                            // optional
  "env": { "VAULT_NAMESPACE": "openai" },      // optional, key/value strings
  "passEnv": ["VAULT_TOKEN"],                  // optional, each must match env id regex
  "trustedDirs": ["/usr/local/bin"],           // optional, max 64, all absolute
  "allowInsecurePath": false,                  // DANGEROUS override
  "allowSymlinkCommand": false                 // DANGEROUS override
}
```

Validation rules for exec:

- `command` is checked for shell-injection / unsafe patterns by `isSafeExecutableValue` AND must be an absolute path.
- `trustedDirs[]` entries must all be absolute paths.
- `passEnv[]` entries must match the env id regex (uppercase).

## `secrets.defaults`

Default provider alias per source kind. Lets you write `{source: "env", id: "..."}` without `provider` and have it resolve to the configured default.

```jsonc
"secrets.defaults": {
  "env": "default",
  "file": "vaultfile",
  "exec": "vault"
}
```

Aliases must match the provider-alias regex (lowercase).

## `secrets.resolution` -- batch tuning

```
secrets.resolution.maxProviderConcurrency (1..16)
secrets.resolution.maxRefsPerProvider     (1..4096)
secrets.resolution.maxBatchBytes          (1..5MB)
```

Keep defaults unless resolving many refs is a measurable bottleneck.

## Writing a SecretRef anywhere

Inline the SecretRef object as the update value -- the schema validates the shape before the write lands:

```
// Native Player One vault ref (preferred)
site_admin({
  action: "update_config",
  section: "channels",
  updates: { discord: { token: { source: "vault", provider: "player-one", id: "vault-item-id" } } }
})

// Env ref
site_admin({
  action: "update_config",
  section: "channels",
  updates: { discord: { token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" } } }
})

// File ref
site_admin({
  action: "update_config",
  section: "channels",
  updates: { discord: { token: { source: "file", provider: "vaultfile", id: "/channels/discord/token" } } }
})

// Exec ref
site_admin({
  action: "update_config",
  section: "channels",
  updates: { discord: { token: { source: "exec", provider: "vault", id: "discord/bot-token" } } }
})
```

`site_admin` does not eagerly resolve the ref at write time. Verify that the vault
item exists and has a use grant for the intended integration before writing it.
External adapter failures also surface later as runtime authentication errors.

## Defining an external adapter

`secrets.providers.<alias>` is just another nested key under the `secrets` section -- write the provider object directly:

```
site_admin({
  action: "update_config",
  section: "secrets",
  updates: {
    providers: {
      vault: {
        source: "exec",
        command: "/usr/local/bin/player-one-vault",
        args: ["read", "openai/api-key"],
        jsonOnly: true,
        passEnv: ["VAULT_TOKEN"],
        trustedDirs: ["/usr/local/bin"],
        timeoutMs: 5000
      }
    }
  }
})
```

Or define an env provider plus default in one write:

```
site_admin({
  action: "update_config",
  section: "secrets",
  updates: {
    providers: { default: { source: "env" } },
    defaults: { env: "default" }
  }
})
```

## Eager resolution at startup

The runtime resolves SecretRefs eagerly at startup into an in-memory snapshot. If a ref doesn't resolve, the section that uses it may be degraded but the runtime should still start (secret resolution is decoupled from config validation). Bad refs surface as runtime auth failures, not load failures.

## Failure modes

- **Wrong native vault provider.** Native refs require `provider: "player-one"`.
- **Lowercase env id.** `id: "openai_api_key"` fails the env-id regex. Use uppercase.
- **Relative command path on exec provider.** Always absolute (`/usr/local/bin/...`).
- **Provider alias with uppercase or hyphen-prefix.** Aliases are lowercase, must start with a letter. `Vault` or `-vault` is rejected.
- **`mode: "singleValue"` with a JSON-pointer id.** Mismatch. SingleValue refs always use `id: "value"`.
- **Inlining a secret value as a string.** Schema accepts it (string union) but exposes the secret. Use a native vault reference.
- **Exec provider rejecting at startup.** Common: `command` is symlinked, in an un-trusted dir, or the binary has unsafe chars in its path. Use `allowSymlinkCommand` / `allowInsecurePath` only with explicit operator approval.

## Why this matters

A bad write here can expose plaintext config or leave channels and integrations unable
to authenticate. Prefer a native Player One vault reference, verify its use grant, and use
ENV, file or exec only for an explicitly operator-managed external source.
