---
name: fold-api-auth
parent: fold-api
description: "Authenticate against Fold without placing its bearer token in model context. Covers vault references, token scope intersected with current user authority, fail-closed scope handling, and the meaning of 401, 403 and 404."
metadata:
  player-one:
    emoji: "🔑"
tier: deferred
tags: [fold, api, auth, token, bearer]
disable-model-invocation: true
---

# Fold API: authentication

Every protected route needs a Fold bearer credential. The agent sees only metadata and immutable references; `player-one-vault` replaces an authorised command reference when it starts the child. A token's public prefix may appear in listings, but its secret half stays outside model context.

Effective project access is the intersection of the API token's scope and the owning user's current authority. A token never preserves access the user has since lost, and administrator status does not bypass the token's project scope. Malformed scopes fail closed. When an explicit bearer token is present, Fold does not combine it with a browser session identity.

## Find the existing authority

The runtime is provisioned with the Fold credential. Search `oc_vault` metadata for the Fold item and keep its command reference. Existing durable assignment works immediately; if it is absent, request it once with `oc_vault` and retry after assignment. `player-one-vault` never asks Main to approve each command.

The Fold URL is non-secret integration metadata. Read it through `fold-tools` or the configured integration, not by inspecting runtime ENV or config. If no Fold integration or item exists, tell the user that Fold is not configured rather than trying to mint a token.

Fold bootstrap and admin-key recovery belong to a trusted operator surface. They must capture any one-time token directly into the vault. An ordinary agent must not put an admin or bootstrap credential in chat or persistent command text.

## Verify a token before you trust it

```bash
player-one-vault curl -s -H 'Authorization: Bearer vault:{item-id}' "$FOLD_URL/auth/me"
```

Returns your user record on success. Do this once at the start rather than discovering a dead token three calls deep.

## Mint a token (needs an existing valid token)

Token creation returns new secret material once, so a model-visible command response is not acceptable. Ask main or the operator to use a trusted Fold management surface that captures the returned token directly into the vault and returns only item metadata. List and revoke operations may use authorised `player-one-vault` commands because they do not return token material.

Give every machine its own named token. When a machine is decommissioned, revoke by id, don't rotate everything.

## 401, 403 and 404

- **401 Unauthorized** means the credential is missing, malformed, expired or revoked. Verify the vault item against `/auth/me`; the operator replaces it through a trusted surface when needed.
- **403 Forbidden** means the caller can read the item but cannot perform this mutation, for example a viewer trying to pause indexing, or lacks the role required for an administrator-only route.
- **404 Not Found** means the item is absent, outside the token's scope, or outside the user's current read authority. Fold deliberately does not reveal which case applies.

Do not ask for a broader credential as the first response. Confirm the intended item and let the operator adjust the user's project role or issue a correctly scoped token through the trusted management surface.
