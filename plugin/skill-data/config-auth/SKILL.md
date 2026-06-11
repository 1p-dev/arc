---
name: config-auth
description: "Writing to `auth.*` -- named auth profiles, per-provider failover ordering, and billing-failure cooldown tuning. This is the AGENT-MODEL auth config (provider credentials with failover), NOT `gateway.auth.*` (gateway HTTP/WebSocket access -- that's in config-gateway)."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F510"
disable-model-invocation: true
---

# `auth.*` -- provider auth profiles and failover

**This is provider/model auth -- not gateway auth.** For gateway HTTP/WebSocket auth (`gateway.auth.mode`, `token`, `password`, `trusted-proxy`), read `config-gateway`.

## Shape

```
auth.profiles                            -- named auth profiles: provider + mode + optional email
auth.order                               -- ordered profile IDs per provider (failover)
auth.cooldowns.billingBackoffHours (default 5)
auth.cooldowns.billingBackoffHoursByProvider     -- per-provider overrides
auth.cooldowns.billingMaxHours (default 24)
auth.cooldowns.failureWindowHours (default 24)
```

### `auth.profiles`

```jsonc
"auth": {
  "profiles": {
    "openai-primary": { "provider": "openai", "mode": "api-key" },
    "openai-fallback": { "provider": "openai", "mode": "oauth", "email": "ops@example.com" },
    "anthropic-primary": { "provider": "anthropic", "mode": "api-key" }
  },
  "order": {
    "openai": ["openai-primary", "openai-fallback"],
    "anthropic": ["anthropic-primary"]
  }
}
```

Profile mode values are provider-specific. Common: `"api-key"`, `"oauth"`, `"token"`, `"aws-sdk"`.

### `auth.order` -- failover

Per-provider ordered list of profile ids. When the active profile fails (billing error, auth refusal), the next in line is tried. Profiles in cooldown are skipped.

### Cooldowns

When a profile fails with a billing-related error:

- First failure: backoff for `billingBackoffHours` (default 5).
- Repeated failures inside `failureWindowHours` (default 24): backoff escalates.
- Cap: `billingMaxHours` (default 24).

`billingBackoffHoursByProvider` lets you set tighter or looser backoffs per provider (e.g. expensive Anthropic = longer cooldown).

## Common writes

### Add a fallback auth profile

```
site_admin({
  action: "update_config",
  section: "auth",
  updates: {
    profiles: {
      "openai-fallback": { provider: "openai", mode: "oauth", email: "ops@example.com" }
    },
    order: { openai: ["openai-primary", "openai-fallback"] }
  }
})
```

### Loosen billing cooldown for a flaky provider

```
site_admin({
  action: "update_config",
  section: "auth",
  updates: { cooldowns: { billingBackoffHoursByProvider: { openai: 2, anthropic: 8 } } }
})
```

## Restart impact

Hot-applied. Subsequent provider calls use the new auth chain.

## Failure modes

- **Profile id in `order[]` doesn't exist in `profiles`.** That entry is skipped in failover -- no load error.
- **All profiles for a provider in cooldown.** Provider calls fail until cooldown expires. Tune `billingBackoffHours` per provider if the limit fires too often.
- **Confusing this with `gateway.auth`.** Different section, different purpose. `auth.*` controls how the platform authenticates to model providers; `gateway.auth.*` controls how clients authenticate to the gateway.
