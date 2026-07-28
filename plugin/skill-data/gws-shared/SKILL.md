---
name: gws-shared
version: 1.2.9
description: "gws CLI: on-demand installation, Easy-brokered Google Workspace OAuth, monthly maintenance, global flags and output formatting."
metadata:
  openclaw:
    emoji: "🔗"
    category: "productivity"
tier: deferred
---

# gws shared reference

## Install on demand (it persists)

`gws` is not pre-installed. Install it only when a Google Workspace API is genuinely needed. The Easy tools area is persistent, so one installation survives restarts and image rolls.

```bash
command -v gws || npm install -g @googleworkspace/cli
gws --version
```

If the npm-installed binary is incompatible with the image, install the matching static musl release into `$EASY_TOOLS/bin`. Do not bake `gws` or `gcloud` into the tenant image.

## Connected OAuth

New connections use the tenant's Google Workspace OAuth app. The encrypted vault stores only the durable client ID, client secret, refresh token and granted scopes. The trusted gateway refreshes short-lived access tokens in memory and projects only the current token into authorised Google API requests. The child process receives a harmless marker in `GOOGLE_WORKSPACE_CLI_TOKEN`, never the real token or refresh bundle.

Completing a connection does not alter a standalone `gws` keyring or ordinary shell environment. A bare `gws` command may therefore select stale local state and is never a valid connected operation; every schema or API command must use the structured execution fields below.

Do not run `gws auth login`, `gws auth setup`, `gcloud auth login` or `gws auth status` on the instance. Do not ask the operator to paste credentials, tokens or verification codes. If no connected Google Workspace Vault item exists, return to the parent `google-workspace` skill and run its same-chat guided setup. That flow uses `connections` plus secure `user_prompt`; it does not require a separate Easy settings page.

For every operation:

1. Reuse the exact connected `oauth-bundle` ref already held in the current task or conversation TODO. Search with `oc_vault`, using the `google-workspace` tag or account hint, only when no exact ref is available. Search is discovery, not validation: sharing, rotation and bundle upgrades retain the item ID; an access error means restore access to the same ref, while only a confirmed missing item requires rediscovery. Never read its material.
2. Prime public Discovery with a direct schema command and the exact Vault ref in `exec`'s structured `connectionRef` field:

```json
{
  "command": "gws schema <service>.<resource>.<method>",
  "connectionRef": {
    "source": "vault",
    "provider": "easy",
    "id": "<exact-vault-item-id>"
  }
}
```

Easy validates access to that connected item without opening its OAuth material, runs the schema lookup as the isolated connected-tool identity and automatically selects the connection's private GWS state. The returned schema includes an `easyVaultPolicyHint` with the public API `scheme`, `host`, `port`, HTTP `method` and full `pathTemplate`; use that hint to prepare the binding. Never construct, inspect or pass a cache path or `GOOGLE_WORKSPACE_CLI_CONFIG_DIR`. The platform keeps one opaque subdirectory per Vault connection, so different Google accounts never share account-specific helper state such as `account_timezone`. Kubernetes discards this state with the pod; bare metal retains it in the isolated runtime home. Losing it is harmless because `gws` rebuilds it.
3. Reuse or prepare an exact HTTP proxy binding for consumer `google-workspace` with `oc_vault action=request`. Use the schema's `easyVaultPolicyHint` for the real API destination, substitute known path parameters as narrowly as the task allows, use bearer injection, and include the environment alias `GOOGLE_WORKSPACE_CLI_TOKEN`. The durable agent/project assignment authorises this automatically; this action creates enforcement state, not another approval. Do not add a Discovery host or wildcard host or path to compensate for missing platform state.
4. Run the unchanged `gws` command with that binding ID in `exec`'s `vaultBinding` field. Easy derives the same connection state from the binding's Vault item ID. Do not set `GOOGLE_WORKSPACE_CLI_TOKEN` or `GOOGLE_WORKSPACE_CLI_CONFIG_DIR` yourself, and do not place the binding ID in command text, files or notes.
5. After success or failure, follow `exec`'s vault-session release notice. If the tool reports an internal connection-state failure, report it once with the exact error and stop. Do not inspect or delete platform state, fall back to a workspace cache, or retry in a loop.

The durable Vault assignment is the only credential approval. A binding remains destination-specific enforcement, so a different Google API host, path or write method needs another exact binding, created automatically while that assignment remains valid. If Google rejects the refresh token, report that the Workspace connection must be reconnected. Never fall back to exposing the OAuth bundle.

If Google returns `SERVICE_DISABLED`, `accessNotConfigured`, or says an API is disabled in the Cloud project, the OAuth connection and Vault binding may already be healthy. Follow the selected-service enablement and verification flow in `google-workspace`; do not reconnect OAuth or replace the Vault item for this error.

If an older tenant already uses `/data/state/gws`, `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`, `GOOGLE_APPLICATION_CREDENTIALS` or a file keyring, leave that source working and load `heal-vault-migration` before changing its consumers.

## Email routing

For a generic request such as "send me an email" or "notify me", use the native `email-connect` or `communication` path. When the operator explicitly asks to act through their connected Gmail account, `gws` may read or send mail if the connected app has the required scope. `--from` selects only a verified send-as alias of that mailbox.

## Monthly maintenance

On load, inspect the attached skill notes for the newest `gws update check YYYY-MM-DD` entry. Check at most once per calendar month, after the active Workspace operation or during setup, never in the middle of a user task.

When due, compare `gws --version` with the stable `@googleworkspace/cli` release and review the official release notes for breaking changes. If safe, update through `npm install -g @googleworkspace/cli@<version>`, then verify `gws --version` and use the current connection ref with a public schema command such as `gws schema drive.files.list`. If verification fails, reinstall and verify the previous version.

Record every due check with `save_memory({ skill: "gws-shared", lesson: "gws update check YYYY-MM-DD: installed <version>; available <version>; outcome <updated|current|deferred|rolled back>." })`. Record a deferred or failed check too, so another agent does not repeat it in the same month.

## Global flags

| Flag | Description |
|------|-------------|
| `--format <FORMAT>` | Output format: `json` (default), `table`, `yaml`, `csv` |
| `--dry-run` | Validate locally without calling the API |
| `--sanitize <TEMPLATE>` | Screen responses through Model Armor |

## CLI syntax

```bash
gws <service> <resource> [sub-resource] <method> [flags]
```

### Method flags

| Flag | Description |
|------|-------------|
| `--params '{"key": "val"}'` | URL/query parameters |
| `--json '{"key": "val"}'` | Request body |
| `-o, --output <PATH>` | Save binary responses to file |
| `--upload <PATH>` | Upload file content (multipart) |
| `--page-all` | Auto-paginate (NDJSON output) |
| `--page-limit <N>` | Max pages when using --page-all (default: 10) |
| `--page-delay <MS>` | Delay between pages in ms (default: 100) |

## Security rules

- Never output OAuth material, tokens, binding IDs or vault capabilities.
- Confirm with the user before write or delete commands.
- Prefer `--dry-run` for destructive operations.
- Use `--sanitize` when content needs Model Armor screening.
