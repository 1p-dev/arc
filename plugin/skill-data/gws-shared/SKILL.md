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

The instance is headless. Do not give an agent a service-account JSON file,
private key, refresh token or access token, even on the PVC. The current generic
HTTP broker cannot safely adapt `gws` because the CLI expects raw OAuth or
service-account material. Store new material through the vault capture path and
ask `main` for a named Google Workspace adapter; fail closed until one exists.
If this CLI already uses `/data/state/gws`, `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`, `GOOGLE_APPLICATION_CREDENTIALS` or a file keyring, leave that source available and load `heal-vault-migration` before converting its consumers.

A no-DWD service account **can**: read/edit files, Sheets, Docs explicitly shared with it as Editor; create files inside a **Shared Drive** it belongs to; read/write Calendar events on calendars in its ACL (`sendUpdates=none` — it can't notify attendees). It **cannot**: send Gmail, read a user's private mailbox, create files in "My Drive" (403 `storageQuotaExceeded`), or touch anything not shared with it. Onboarding = the operator shares the specific files/folder/calendar (or a Shared Drive) with the SA email, once.

**Gmail read (rare):** needs a trusted, gateway-owned OAuth connector with the
minimum scope such as `gmail.readonly`. Never copy an `authorized_user` file or
refresh token into an agent-readable path.

**Never, on the pod:** `gws auth login` / `gws auth setup` / `gcloud auth login` (localhost-redirect OAuth that can't complete headless — it has burned 170+ turns), nor `GOOGLE_WORKSPACE_CLI_TOKEN` for anything durable (it's a ~60-minute access token, dead long before a restart).

**Credential hygiene:** use one identity per tenant, minimal scopes and only
explicitly shared resources. The key stays in the encrypted vault and must never
be committed, baked into the image, copied to a workspace or exposed to an agent
process.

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
