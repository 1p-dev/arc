---
name: gws-shared
version: 1.0.0
description: "gws CLI: Shared patterns for authentication, global flags, and output formatting."
metadata:
  openclaw:
    emoji: "🔗"
    category: "productivity"
tier: deferred
---

# gws — Shared Reference

## Install on demand (it persists)

`gws` is **not pre-installed**. Install it the first time you genuinely need a Google Workspace **API** (Drive, Sheets, Docs, Calendar). It **persists across restarts** because the tools area is on the PVC, so you install once:

```bash
command -v gws || npm i -g @googleworkspace/cli   # lands in the persistent prefix ($EASY_TOOLS/npm)
gws auth status                                    # auth_method != "none" ⇒ already connected
```

(If a base-image bump ever breaks the npm binary, grab the static **musl** build instead — `x86_64-unknown-linux-musl` from the releases — into `$EASY_TOOLS/bin`; it has no glibc dependency. Do **not** chase the old "needs GLIBC_2.39, pin 0.21.1" story — that was a wrong-asset misdiagnosis.)

## Do NOT use gws to send email

`gws` **cannot send Gmail as a human** on Easy: domain-wide delegation was removed from the CLI, so a service account has no mailbox to send from, and the interactive user-OAuth login can't complete on a headless pod. For "send me an email" / "email X", use the native email path (`email-connect` → SMTP, or `communication`). `--from` only selects a **verified send-as alias of the already-authenticated mailbox**; it is not impersonation.

## Authentication (headless, persistent)

The instance is **headless** (no browser, no OS keyring). gws's config + credentials dir is already pinned to the PVC (`GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/data/state/gws`, `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file`), so once authenticated it **stays** authenticated across restarts.

**Service account (recommended — non-interactive, zero login):** for Drive / Sheets / Docs / Calendar on resources the operator **shares with the service-account's email**. Drop the SA key on the PVC and point gws at it:

```bash
export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/data/state/gws/sa.json   # (or GOOGLE_APPLICATION_CREDENTIALS)
```

A no-DWD service account **can**: read/edit files, Sheets, Docs explicitly shared with it as Editor; create files inside a **Shared Drive** it belongs to; read/write Calendar events on calendars in its ACL (`sendUpdates=none` — it can't notify attendees). It **cannot**: send Gmail, read a user's private mailbox, create files in "My Drive" (403 `storageQuotaExceeded`), or touch anything not shared with it. Onboarding = the operator shares the specific files/folder/calendar (or a Shared Drive) with the SA email, once.

**Gmail read (rare):** needs a one-time **user** OAuth done **off the pod** (a machine with a browser): `gws auth login -s gmail` or `gcloud auth application-default login --no-launch-browser`, scoped to the minimum (`gmail.readonly`), then copy the resulting `authorized_user` / credentials file onto the PVC at `/data/state/gws`.

**Never, on the pod:** `gws auth login` / `gws auth setup` / `gcloud auth login` (localhost-redirect OAuth that can't complete headless — it has burned 170+ turns), nor `GOOGLE_WORKSPACE_CLI_TOKEN` for anything durable (it's a ~60-minute access token, dead long before a restart).

**Credential hygiene:** create the SA in a **fresh, modern GCP project** (not a legacy `domain.com:api-project-…` colon project — the colon breaks tooling and the SA email). One SA **per tenant**, minimal scopes, share only what's needed. The key lives **only** on the PVC, `chmod 600`, **never** committed (this repo is public) and never baked into the image.

## Global Flags

| Flag | Description |
|------|-------------|
| `--format <FORMAT>` | Output format: `json` (default), `table`, `yaml`, `csv` |
| `--dry-run` | Validate locally without calling the API |
| `--sanitize <TEMPLATE>` | Screen responses through Model Armor |

## CLI Syntax

```bash
gws <service> <resource> [sub-resource] <method> [flags]
```

### Method Flags

| Flag | Description |
|------|-------------|
| `--params '{"key": "val"}'` | URL/query parameters |
| `--json '{"key": "val"}'` | Request body |
| `-o, --output <PATH>` | Save binary responses to file |
| `--upload <PATH>` | Upload file content (multipart) |
| `--page-all` | Auto-paginate (NDJSON output) |
| `--page-limit <N>` | Max pages when using --page-all (default: 10) |
| `--page-delay <MS>` | Delay between pages in ms (default: 100) |

## Security Rules

- **Never** output secrets (API keys, tokens) directly
- **Always** confirm with user before executing write/delete commands
- Prefer `--dry-run` for destructive operations
- Use `--sanitize` for PII/content safety screening

