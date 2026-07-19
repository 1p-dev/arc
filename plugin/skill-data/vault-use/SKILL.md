---
name: vault-use
description: Hidden contract for finding Easy vault items and using immutable references in local commands, including permission, repeated use, grants, sessions and legacy recovery. Load when an agent needs an API key, password, private key or secure note.
parent: vault-router
tier: deferred
metadata:
  openclaw:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault use

Use this workflow whenever an agent-controlled process needs secret-backed authority. Platform-owned provider, image, voice, channel and OAuth tools remain trusted server-side consumers and accept native vault references directly. Flowdown artefacts use their structured `rt.credentials` runtime.

## Contract

- A native reference such as `{ "source": "vault", "provider": "easy", "id": "..." }` identifies an item. `oc_vault` also returns its command form, `vault:{item-id}`. Neither carries the value or permission.
- New items belong to the current project by default. Ordinary agents can search permitted metadata with `oc_vault`: names, descriptions, kinds, tags, aliases and dates. Search covers the current project and globally shared items; cross-project discovery needs a discover grant. Sandboxed and passthrough agents have no vault surface.
- Credential and private-key items are use-only. `secure-note` is readable only through an explicit read grant and operator confirmation because its content enters model context.
- Use requires a matching grant. Command permission is scoped to the principal, project, item and lifetime; structured HTTP and signing consumers add destination and operation policy.
- Bindings and broker capabilities are internal authority. Never request, print, copy or persist them. Agent-authored commands supply only immutable item references.

## Workflow

1. Collect a new value with a `user_prompt` secret field. The browser writes it directly to the vault and returns only its native reference. Add searchable metadata and persistence for a long-lived item.
2. Search with `oc_vault` before creating another item. Use the exact old ENV or saved credential name when known because legacy names are aliases. Results are fuzzy-ranked metadata candidates. If none is recognisable, omit `query` to browse every discoverable item and follow `nextCursor` until absent because migrated titles and descriptions may be generic.
3. Put the returned command reference literally in the top-level execution command: `easy-vault somecommand --password 'vault:{item-id}'`. For tools that only read ENV, use `easy-vault env API_KEY='vault:{item-id}' somecommand`. A reference hidden inside a script or generated file cannot be prepared by the gateway.
4. Run the command. If permission is absent, Easy creates a durable request for `main` and tells you to retry the same command after approval. Do not broaden or duplicate the request. Existing permission is used immediately.
5. Reuse the approved session for repeated calls while the same permission still applies. It is not consumed after one request. Release every returned session with `oc_vault` `release` when the operation is finished; idle and absolute timeouts, revocation and item rotation remain backstops.

## Boundaries and recovery

`easy-vault` substitutes each approved reference in child argv. The child and same-identity or privileged OS observers can therefore access the value. The supervisor removes exact raw values from stdout and stderr, but transformed, partial or encoded forms are outside that filter. Prefer a structured broker consumer when destination-level enforcement matters.

Local vault authority never crosses an SSH hop and is unavailable to commands running on a remote Linux or Windows host. Those commands continue without local credentials; remote secret use needs a separately trusted remote broker.

If an item is missing, duplicated, still supplied through ENV or a file, or an active integration lost its binding, leave its legacy source intact and load `heal-vault-migration`. Retire plaintext only after every known consumer has been converted and tested.
