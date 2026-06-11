---
name: fold-api-auth
parent: fold-api
description: "Authenticate against a Fold instance over HTTP: where the bearer token comes from on Easy, how to verify it, how to mint a fresh one, and what 401 vs 403 actually mean. Use when a Fold API call returns 401/403, when you can't find a token, or when you need to create a scoped/expiring token. Trigger on 'fold token', 'fold 401', 'fold unauthorized', 'fold forbidden', 'create fold api token', 'verify fold token', 'fold bootstrap'."
metadata:
  openclaw:
    emoji: "🔑"
tier: deferred
tags: [fold, api, auth, token, bearer]
disable-model-invocation: true
---

# Fold API: authentication

Every protected route wants `Authorization: Bearer $FOLD_TOKEN`. A token is `fold_<prefix>_<secret>`. The `<prefix>` is the public half (shows up in listings); the `<secret>` is shown **once, at creation, never again**.

## Where your token comes from (on Easy, you already have one)

The gateway is provisioned with the credential. You do **not** mint one in the normal path. Read it, in order:

1. `process.env.FOLD_TOKEN` (and `process.env.FOLD_URL`) if the gateway has them on the environment; **or**
2. `env.vars.FOLD_TOKEN` / `env.vars.FOLD_URL` in `openclaw.json` -- the usual place on bare-metal deploys. In Docker they live on the gateway container's env instead.

If Fold is configured on this deploy, `FOLD_TOKEN` is present -- use it. If neither env nor `openclaw.json` has it, Fold simply isn't configured here; tell the user that rather than trying to mint a token. The cases below only matter if you are standing up or administering the Fold server itself.

- **`ADMIN_API_KEY`.** If the server was booted with this env var set, that value *is* a working admin token. Only relevant if you control the server's environment.
- **Bootstrap.** `POST /auth/bootstrap` with `{ "token": "<ADMIN_BOOTSTRAP_TOKEN>", "email": "...", "name": "..." }` mints the very first admin user and returns a token. One-time, on a fresh instance.

Don't try to brute past auth. If you have no token and none is configured, ask the human who runs the instance.

## Verify a token before you trust it

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/auth/me"
```

Returns your user record on success. Do this once at the start rather than discovering a dead token three calls deep.

## Mint a token (needs an existing valid token)

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "ci-runner", "expires_in_days": 90 }' \
  "$FOLD_URL/auth/tokens"
```

Response carries the secret **once**: `{ id, name, token, token_prefix, created_at, expires_at }`. Capture `token`; it is unrecoverable. `expires_in_days` is optional (omit for non-expiring). List with `GET /auth/tokens`, revoke with `DELETE /auth/tokens/{token_id}`.

Give every machine its own named token. When a machine is decommissioned, revoke by id, don't rotate everything.

## 401 vs 403, because they mean different things

- **401 Unauthorized** -- the token is missing, malformed, expired, or revoked. The problem is the token itself. Re-check the header, verify with `/auth/me`, get a new one.
- **403 Forbidden** -- the token is *valid* but the user behind it lacks access to **this project** (or lacks admin for an admin-only route like provider config). The fix is access, not a new token: the operator must grant this user/group membership on the project, or you must target a project you can see.

Don't respond to a 403 by minting another token; it'll have the same access. Surface it: "my token works but isn't allowed on project X".
