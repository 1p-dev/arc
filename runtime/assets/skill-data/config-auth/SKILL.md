---
name: config-auth
description: "Provider/model auth -- named auth profiles, per-provider failover ordering, billing-failure cooldown tuning. NOTE: profiles have MOVED to the auth-profiles store (auth-profiles.json), managed by the `providers` tool (connect), and account order to the account pools (`routing` update_pool), both also on Admin → Accounts & Pools, not `site_admin`; this section is now mainly the cooldown-tuning reference. NOT `gateway.auth.*` (runtime HTTP/WebSocket access -- that's config-gateway)."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F510"
disable-model-invocation: true
---

# `auth.*` -- provider auth profiles and failover

**This is provider/model auth -- not runtime auth.** For runtime HTTP/WebSocket auth (`gateway.auth.mode`, `token`, `password`, `trusted-proxy`), read `config-gateway`.

## READ FIRST -- profiles + order moved to the auth-profiles store

Auth profiles and their failover order are no longer hand-written `1p.json`
keys. Credentials live in the per-agent **auth-profiles store**
(`auth-profiles.json`) and account order in the **account pools**; the way to
manage them is the `providers` and `routing` tools + Admin → Accounts & Pools,
not `site_admin`:

- Connect an account / set its key -> `providers connect` (a `label` adds a
  second account under the same provider, e.g. `anthropic:work`).
- Account failover order -> the account pool's own order, set with the `routing`
  tool's `update_pool` (the operator approves a card). `providers set_order`
  shows it and hands you the `update_pool` call; it writes nothing.
- Which PROVIDER (brand) is the implicit default -> the `routing` tool's
  `set_provider_order`, a different store. See `config-routing`.
- Per-account cooldown / usage state -> auth-profiles `usageStats[profileId]`,
  surfaced by `cooldowns.list`; not a config field.

OAuth / subscription sign-in is browser-only (the operator's to do). See
`ui-providers` and the `model-provider-dispatch` concept. The `auth.cooldowns.*`
tuning knobs below are the only part of this section you might still set in
config -- verify the deployment hasn't moved them to the store before writing.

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

### Add a fallback account / set failover order -- the `providers` and `routing` tools

```
// first collect the key with a form card's secret field (persist); the answer carries this native ref
providers({ action: "connect", provider: "openai", label: "fallback", credentialRef: <persisted.api_key.secretRef> })

// then ask for the call that sets which account is tried first; this one writes nothing
providers({ action: "set_order", provider: "openai", order: ["openai:primary", "openai:fallback"] })

// and make the call it returns in `calls`, as it is: `accountOrder` is the pool's WHOLE list. The operator approves a card
routing({ action: "update_pool", poolId: "default", accountOrder: [<every account of the pool, in order>] })
```

These write the auth-profiles store and the account pool, not `1p.json`. Do NOT `site_admin`
`auth.profiles` / `auth.order` -- those keys are superseded by the store. OAuth
accounts (`mode: "oauth"`) are added by the operator in the browser, not here.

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
- **Confusing this with `gateway.auth`.** Different section, different purpose. `auth.*` controls how the platform authenticates to model providers; `gateway.auth.*` controls how clients authenticate to the runtime.
