---
name: fold-api-auth
parent: fold-api
description: "Authenticate against a Fold instance without placing its bearer token in model context: find the vault item, use its immutable command reference, route token creation to a trusted surface, and distinguish 401 from 403."
metadata:
  openclaw:
    emoji: "🔑"
tier: deferred
tags: [fold, api, auth, token, bearer]
disable-model-invocation: true
---

# Fold API: authentication

Every protected route needs a Fold bearer credential. The agent sees only metadata and immutable references; `easy-vault` replaces an authorised command reference when it starts the child. A token's public prefix may appear in listings, but its secret half stays outside model context.

## Find the existing authority

The gateway is provisioned with the Fold credential. Search `oc_vault` metadata for the Fold item and keep its command reference. Existing durable assignment works immediately; if it is absent, request it once with `oc_vault` and retry after assignment. `easy-vault` never asks Main to approve each command.

The Fold URL is non-secret integration metadata. Read it through `fold-tools` or the configured integration, not by inspecting gateway ENV or config. If no Fold integration or item exists, tell the user that Fold is not configured rather than trying to mint a token.

Fold bootstrap and admin-key recovery belong to a trusted operator surface. They must capture any one-time token directly into the vault. An ordinary agent must not put an admin or bootstrap credential in chat or persistent command text.

## Verify a token before you trust it

```bash
easy-vault curl -s -H 'Authorization: Bearer vault:{item-id}' "$FOLD_URL/auth/me"
```

Returns your user record on success. Do this once at the start rather than discovering a dead token three calls deep.

## Mint a token (needs an existing valid token)

Token creation returns new secret material once, so a model-visible command response is not acceptable. Ask main or the operator to use a trusted Fold management surface that captures the returned token directly into the vault and returns only item metadata. List and revoke operations may use authorised `easy-vault` commands because they do not return token material.

Give every machine its own named token. When a machine is decommissioned, revoke by id, don't rotate everything.

## 401 vs 403, because they mean different things

- **401 Unauthorized** -- the stored credential is missing, malformed, expired or revoked. Verify the item against `/auth/me`; main or the operator replaces it through a trusted surface when needed.
- **403 Forbidden** -- the token is *valid* but the user behind it lacks access to **this project** (or lacks admin for an admin-only route like provider config). The fix is access, not a new token: the operator must grant this user/group membership on the project, or you must target a project you can see.

Don't respond to a 403 by requesting another credential; it will have the same access. Surface it: "the Fold connection works but isn't allowed on project X".
