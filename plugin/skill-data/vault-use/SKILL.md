---
name: vault-use
description: Hidden contract for finding and using Easy vault items without exposing their values. Load when an agent needs an API key, password, private key or secure note, or needs permission, grants or bindings.
parent: vault-router
tier: deferred
metadata:
  openclaw:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault use

Use this workflow whenever an agent-controlled process needs secret-backed authority. Platform-owned provider, image, voice, channel and OAuth tools remain trusted server-side consumers and accept native vault references directly.

## Contract

- A native reference such as `{ "source": "vault", "provider": "easy", "id": "..." }` identifies an item but carries no secret value or permission to use it.
- New items belong to the current project by default. Ordinary agents can search permitted metadata with `oc_vault`: names, descriptions, kinds, tags, aliases and dates. Search covers the current project and globally shared items; cross-project discovery needs a discover grant. Sandboxed and passthrough agents have no vault surface.
- Credential and private-key items are use-only. `secure-note` is readable only through an explicit read grant and operator confirmation because its content enters model context.
- Use requires both a matching grant and an exact binding. The binding fixes the principal, project, consumer, purpose, protocol, destination, methods, path scope, response policy and lifetime.
- A broker capability is short-lived delegated authority, not the secret. Never request, print, copy or persist it. Supply only the approved binding ID through the dedicated tool field; the trusted wrapper handles any internal capability transport.

## Workflow

1. Collect a new value with a `user_prompt` secret field. The browser writes it directly to the vault and returns only its native reference. Add searchable metadata and persistence for a long-lived item.
2. Search with `oc_vault` before creating another item. Use the exact old ENV or saved credential name when known because legacy names are aliases. Results are fuzzy-ranked metadata candidates. If none is recognisable, omit `query` to browse every discoverable item and follow `nextCursor` until absent because migrated titles and descriptions may be generic. Select an existing binding only when its project, principal, consumer, purpose and destination match the intended operation.
3. If no matching authority exists, send an exact `oc_vault` use request to main. Include the destination, methods, path scope, response policy and expiry, then check `request_status` or wait for main's decision. Do not broaden or duplicate a request to avoid approval.
4. After approval, leave the command unchanged and put the binding ID in the execution tool's separate `vaultBinding` field. For a CLI or SDK, use an approved HTTP `transport: "proxy"` binding: the trusted runtime wraps the command with `easy-vault`, supplies harmless markers through declared aliases and injects the credential only at the exact approved request field. The key remains broker-only. Flowdown uses structured bindings only through `rt.credentials.request/use/release`.
5. Reuse the approved session for repeated calls while the same binding still applies. It is not consumed after one request.
6. Release it explicitly with `oc_vault` `release` when the operation is finished. Idle and absolute timeouts, revocation and item rotation remain backstops.

## Boundaries and recovery

The broker supports declared adapters only. Use structured requests where possible. A client that ignores its supported proxy or base-URL configuration, requires a raw key file, or needs an undeclared protocol must fail closed; ask main for a named adapter instead of exposing the value.

Local vault authority never crosses an SSH hop and is unavailable to commands running on a remote Linux or Windows host. Those commands continue without local credentials; remote secret use needs a separately trusted remote broker.

If an item is missing, duplicated, still supplied through ENV or a file, or an active integration lost its binding, leave its legacy source intact and load `heal-vault-migration`. Retire plaintext only after every known consumer has been converted and tested.
