---
name: gws-shared
version: 1.2.4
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

New connections use the tenant's Google Workspace OAuth app. The encrypted vault stores only the durable client ID, client secret, refresh token and granted scopes. The trusted gateway refreshes short-lived access tokens in memory and projects only the current token into approved Google API requests. The child process receives a harmless marker in `GOOGLE_WORKSPACE_CLI_TOKEN`, never the real token or refresh bundle.

Do not run `gws auth login`, `gws auth setup`, `gcloud auth login` or `gws auth status` on the instance. Do not ask the operator to paste credentials, tokens or verification codes. If no connected Google Workspace Vault item exists, return to the parent `google-workspace` skill and run its same-chat guided setup. That flow uses `connections` plus secure `user_prompt`; it does not require a separate Easy settings page.

For every operation:

1. Reuse the exact connected `oauth-bundle` ref already held in the current task or conversation TODO. Search with `oc_vault`, using the `google-workspace` tag or account hint, only when no exact ref is available. Search is discovery, not validation: sharing, rotation and bundle upgrades retain the item ID; an access error means restore access to the same ref, while only a confirmed missing item requires rediscovery. Never read its material.
2. Create a unique non-secret `gws` config directory inside the current trusted agent workspace for this operation, then prime its public Discovery cache outside the vault proxy immediately before the API call:

```bash
mkdir -p "$PWD/.easy"
GWS_CONFIG_DIR="$(mktemp -d "$PWD/.easy/gws-cache.XXXXXX")"
chmod 770 "$GWS_CONFIG_DIR"
GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$GWS_CONFIG_DIR" gws schema <service>.<resource>.<method> >/dev/null
printf '%s\n' "$GWS_CONFIG_DIR"
```

Secure commands run as a different principal with a different `HOME`, so the default cache is not shared. The directory must be unique per operation because `gws` can also write account-specific helper state such as `account_timezone`. Keep only temporary `gws` cache data here; never store OAuth material or credentials in the workspace.
3. Reuse or request an exact HTTP proxy binding for consumer `google-workspace`. Derive the real API HTTPS host and paths from this operation's cached Discovery document, permit only the methods and paths needed by the task, use bearer injection, and include the environment alias `GOOGLE_WORKSPACE_CLI_TOKEN`. Do not add a Discovery host or wildcard host or path to compensate for a missing cache.
4. From the same working directory, run the unchanged `gws` command with `GOOGLE_WORKSPACE_CLI_CONFIG_DIR="<returned-cache-path>"` and the approved binding ID in `exec`'s `vaultBinding` field. Do not set `GOOGLE_WORKSPACE_CLI_TOKEN` yourself and do not place the binding ID in command text, files or notes.
5. After success or failure, follow `exec`'s vault-session release notice, then make one guarded cleanup attempt using the exact returned path:

```bash
GWS_CONFIG_DIR="<returned-cache-path>"
case "$GWS_CONFIG_DIR" in
  "$PWD"/.easy/gws-cache.*) rm -rf -- "$GWS_CONFIG_DIR" ;;
  *) printf 'Refusing unexpected gws cache path\n' >&2 ;;
esac
```

Never reuse the directory for another operation or account. A cleanup failure is non-fatal: report it once and continue rather than retrying indefinitely.

An approval is destination-specific. A different Google API host, additional path or write method needs its own exact approval. If Google rejects the refresh token, report that the Workspace connection must be reconnected. Never fall back to exposing the OAuth bundle.

If an older tenant already uses `/data/state/gws`, `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`, `GOOGLE_APPLICATION_CREDENTIALS` or a file keyring, leave that source working and load `heal-vault-migration` before changing its consumers.

## Email routing

For a generic request such as "send me an email" or "notify me", use the native `email-connect` or `communication` path. When the operator explicitly asks to act through their connected Gmail account, `gws` may read or send mail if the connected app has the required scope. `--from` selects only a verified send-as alias of that mailbox.

## Monthly maintenance

On load, inspect the attached skill notes for the newest `gws update check YYYY-MM-DD` entry. Check at most once per calendar month, after the active Workspace operation or during setup, never in the middle of a user task.

When due, compare `gws --version` with the stable `@googleworkspace/cli` release and review the official release notes for breaking changes. If safe, update through `npm install -g @googleworkspace/cli@<version>`, then verify `gws --version` and a public schema command such as `gws schema drive.files.list`. If verification fails, reinstall and verify the previous version.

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
