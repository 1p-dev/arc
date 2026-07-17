---
name: fold-api-auth
parent: fold-api
description: "Authenticate against a Fold instance without exposing its bearer token: find or request the approved broker binding, verify it, route token creation to a trusted surface, and distinguish 401 from 403."
metadata:
  openclaw:
    emoji: "🔑"
tier: deferred
tags: [fold, api, auth, token, bearer]
disable-model-invocation: true
---

# Fold API: authentication

Every protected route needs a Fold bearer credential. The broker injects it from the approved vault item; the agent sees only metadata, the native item reference and the binding. A token's public prefix may appear in listings, but its secret half never enters model context or an agent process.

## Find the existing authority

The gateway is provisioned with the Fold credential. Search `oc_vault` metadata for the Fold item and an exact destination binding. Reuse a matching grant and binding; otherwise request the required project, methods, paths, response policy and expiry from main.

The Fold URL is non-secret integration metadata. Read it through `fold-tools` or the configured integration, not by inspecting gateway ENV or config. If no Fold integration or item exists, tell the user that Fold is not configured rather than trying to mint a token.

Fold bootstrap and admin-key recovery belong to a trusted operator surface. They must capture any one-time token directly into the vault. An ordinary agent must not put an admin or bootstrap credential in a command, body, environment variable or chat response.

## Verify a token before you trust it

```text
easy request <fold-binding> --method GET --url "$FOLD_URL/auth/me"
```

Returns your user record on success. Do this once at the start rather than discovering a dead token three calls deep.

## Mint a token (needs an existing valid token)

Token creation returns new secret material once, so a generic model-visible HTTP response is not an acceptable adapter. Ask main or the operator to use a trusted Fold management surface that captures the returned token directly into the vault and returns only item metadata. List and revoke operations may use a narrow broker binding because they do not reveal the token value.

Give every machine its own named token. When a machine is decommissioned, revoke by id, don't rotate everything.

## 401 vs 403, because they mean different things

- **401 Unauthorized** -- the bound credential is missing, malformed, expired or revoked. Verify the binding against `/auth/me`; main or the operator replaces the vault item through a trusted surface when needed.
- **403 Forbidden** -- the token is *valid* but the user behind it lacks access to **this project** (or lacks admin for an admin-only route like provider config). The fix is access, not a new token: the operator must grant this user/group membership on the project, or you must target a project you can see.

Don't respond to a 403 by requesting another credential; it will have the same access. Surface it: "the Fold connection works but isn't allowed on project X".
