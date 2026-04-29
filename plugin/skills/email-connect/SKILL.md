---
name: email-connect
description: "Connect email as a messaging channel. Walks the user through Gmail, Fastmail, iCloud, Outlook, Proton Bridge, or a generic IMAP/SMTP provider. Configures address, app password, allowlist, and filters. Use when the user asks to connect, link, set up, or configure email."
metadata:
  openclaw:
    emoji: "✉️"
disable-model-invocation: true
---

# Email Connect

Use this skill when the user wants to connect, reconnect, or configure an email account on the agent.

**Prerequisite:** the `email` channel plugin must be loaded — confirm with `gateway({ action: "channels.list" })`. If not present, the operator needs to add `./plugin-email-channel` to `plugins.load.paths` and restart the gateway.

**CRITICAL POLICY RULE:** always set `filters.allowFrom` to the user's own address plus any addresses they explicitly name. Leaving `allowFrom: []` means any sender can drive the agent. Non-LLM spam filters run before the agent ever sees a message.

---

## Connection workflow

### Step 1: Ask the user which provider

> "Which email provider do you want to connect? Gmail, Fastmail, iCloud, Outlook, Proton Bridge, or a custom IMAP/SMTP server?"

Each provider has specific credential mechanics. Pick the matching section below.

### Step 2: Collect credentials via `user_prompt`

Use `user_prompt` with a `secret` field so the password never hits the transcript, and add `persist` so it survives across sessions (the IMAP/SMTP plugin reads the password file every time it reconnects -- it must outlive the chat-redaction vault's 2-min TTL). The `persist.name` becomes the file's basename under `~/.openclaw/credentials/user-prompt/<name>`; pick something stable and account-specific.

Free-text fields (address, label) live in the chat input -- ask for those separately, or in the same `user_prompt` call by combining `secret` with non-secret types like `key-value`.

```
user_prompt({
  title: "Email account details",
  fields: [
    {
      type: "key-value",
      id: "details",
      label: "Account details",
      keys: ["address", "displayName", "accountLabel"],
      allowCustomKeys: false
    },
    {
      type: "secret",
      id: "password",
      label: "App password or IMAP token",
      persist: { "name": "email-<accountLabel>" }
    }
  ]
})
```

Provider-specific pre-prompt guidance you should say BEFORE calling `user_prompt`:

| Provider | What to tell the user |
|---|---|
| **Gmail** | "Gmail requires an **App Password**, not your normal login. Go to https://myaccount.google.com/apppasswords, sign in, create a password labelled 'OpenClaw', and paste it here. 2-factor must be on." |
| **Fastmail** | "Create an IMAP-scoped **app password** at https://app.fastmail.com/settings/security/tokens — normal login passwords will be rejected." |
| **iCloud Mail** | "Generate an **app-specific password** at https://account.apple.com under Sign-In & Security → App-Specific Passwords. 2FA required." |
| **Outlook / Microsoft 365** | "Enable 2-step verification, then create an app password at https://account.microsoft.com/security. Modern personal Outlook blocks basic IMAP auth without it." |
| **Proton Bridge** | "Proton Bridge must be running on this machine. Use the bridge-generated password (not your Proton account password). Host is `127.0.0.1`, IMAP 1143, SMTP 1025 (or whatever Bridge shows)." |
| **Custom IMAP/SMTP** | "I'll ask for the hostnames and ports too. Check your provider's docs for the IMAP and SMTP settings." |

### Step 3: Write the config

Compose the account config based on provider. The `password` field's response includes a `persisted` block with a ready-made `secretRef`:

```json
{ "persisted": { "password": { "name": "email-primary",
                                "path": "/home/.../user-prompt/email-primary",
                                "secretRef": { "type": "file", "path": "/home/.../user-prompt/email-primary" } } } }
```

Drop that `secretRef` straight into the `pass` slot below (it's the same `{type:"file", path:"..."}` shape the email channel already understands). Record the saved name in memory so future sessions can call `vault_resolve_named` instead of re-prompting.

**Gmail:**

```
gateway({ action: "config.patch", path: "channels.email.accounts.<accountLabel>", raw: JSON.stringify({
  address: "<address>",
  displayName: "<displayName>",
  inbound: {
    mode: "imap",
    imap: {
      host: "imap.gmail.com", port: 993, secure: true,
      user: "<address>",
      pass: { type: "file", path: "<vaultRef>" },
      useIdle: true, folder: "INBOX", processExisting: false
    }
  },
  outbound: {
    smtp: {
      host: "smtp.gmail.com", port: 465, secure: true,
      user: "<address>",
      pass: { type: "file", path: "<vaultRef>" }
    },
    replyToMode: "thread",
    from: "<displayName> <<address>>"
  },
  quoteStrip: true,
  filters: {
    requireDmarc: "not-fail",
    rejectAutoSubmitted: true,
    rejectListUnsubscribe: true,
    allowFrom: ["<address>"],
    blockSubject: [],
    blockBody: [],
    attachment: { maxSizeMb: 25, blockExt: [".exe", ".bat", ".scr", ".vbs", ".js"] }
  },
  bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 }
}) })
```

**Fastmail:** `imap.fastmail.com:993` / `smtp.fastmail.com:465` — same shape.

**iCloud:** `imap.mail.me.com:993` / `smtp.mail.me.com:587` (STARTTLS — `secure: false`, port 587).

**Outlook / Microsoft 365:** `outlook.office365.com:993` / `smtp.office365.com:587` (STARTTLS).

**Proton Bridge:** `127.0.0.1:1143` / `127.0.0.1:1025` — set `secure: false` for both.

**Custom:** ask the user for host/port/secure on IMAP and SMTP separately via a second `user_prompt`.

### Step 4: Reload channels

```
gateway({ action: "channels.reload" })
```

This triggers the email plugin's lifecycle hook, which resolves secrets, opens IMAP, and probes SMTP. Watch for `[email-channel] started with N account(s)` in the gateway log.

### Step 5: Verify

Tell the user to send a test email to themselves from another address. If `filters.allowFrom` only contains the user's own address they need to send from that address.

Then check:

```
operator_channel_config({ action: "test", channel: "email", accountId: "<accountLabel>" })
```

This sends a test email via the operator-channel plumbing. If configured, it reaches the operator's configured target with the subject "Test: operator channel".

---

## Pointing operator-channel at this email account

Once the email plugin is up, the operator can route alerts to email via the Communication UI or via `operator_channel_config`. Read the **`communication`** skill for the full picture of how operator_ask / operator_notify fan out. Minimal wiring:

```
operator_channel_config({
  action: "set",
  channels: { email: { to: "<operator address>", label: "primary" } },
  routing: { normal: ["email", "in-app"], critical: ["email", "telegram", "in-app"] }
})
```

---

## Adding a second account

Just run the flow again with a different `accountLabel`. Accounts are independent — each has its own IMAP monitor, thread store, filter rules. Agents can send from any account by passing `accountId` on outbound.

---

## Disconnecting

```
gateway({ action: "config.patch", path: "channels.email.accounts.<accountLabel>", raw: "null" })
gateway({ action: "channels.reload" })
```

Remove the saved password: `vault_resolve_named({ action: "delete", name: "email-<accountLabel>" })`. Engram any learned filter rules first if they were useful.

---

## Config reference

| Field | Type | Description |
|---|---|---|
| `address` | email | The account's email address |
| `inbound.mode` | `"imap"` \| `"webhook"` | `imap` is v1; `webhook` is phase 2 |
| `inbound.imap.useIdle` | bool | Prefer IDLE push, fall back to poll |
| `inbound.imap.pollIntervalMs` | ms | Poll cadence when IDLE unsupported (default 20000) |
| `inbound.imap.processExisting` | bool | On first boot, drain existing unseen (default false) |
| `outbound.replyToMode` | `"thread"` \| `"new"` \| `"inbound-from"` | How to address outbound replies |
| `outbound.from` | string | RFC-5322 From header (`Name <addr>`) |
| `quoteStrip` | bool | Strip "On ... wrote:" history from inbound (default true) |
| `filters.requireDmarc` | `"off"` \| `"not-fail"` \| `"quarantine"` \| `"strict"` | DMARC gate (default `"not-fail"`: reject only explicit DMARC=fail; accept pass / quarantine / reject-policy / no-policy) |
| `filters.allowFrom` | string[] | Allowed sender addresses (glob with `*`) |
| `filters.blockSubject` / `filters.blockBody` | regex[] | Non-LLM spam regex; supports inline `(?i)` flags |
| `filters.attachment.blockExt` | string[] | File extensions to reject (e.g. `.exe`) |
| `filters.rateLimit.perSender` / `perDomain` | `{ count, windowMs }` | Drop sender after N messages in window |
| `bounce.surfaceToOperator` | **always true** | Bounces NEVER silently drop per design |

---

## Error reference

| Symptom | Cause | Fix |
|---|---|---|
| `AUTHENTICATIONFAILED` on IMAP connect | Using normal login password instead of app password | Generate an app password per provider guidance above |
| `Connection timeout` | Firewall or wrong port | Verify ports 993 (IMAP) / 465 (SMTP) are reachable; try 587 for STARTTLS |
| Nothing arrives from IMAP | `processExisting: false` on a mailbox with old unseen mail | Set to `true` once, reload, then flip back |
| Sends succeed but replies go to spam | Missing SPF/DKIM on the `from` address | Configure DNS records at the domain provider |
| Attachments rejected | `blockExt` or `maxSizeMb` | Adjust `filters.attachment` |
| Agent never replies to an inbound email | Sender not in `allowFrom`, or DMARC fails | Add the sender; check `authResults` in the operator inbox |
| Bounces accumulate, operator not alerted | Operator-channel not bound to email | Set `operator_channel_config` routing to include email or another channel |

---

## What NOT to do

- Do not ask the user for their normal login password — Gmail/Outlook/iCloud all reject it. Always app passwords.
- Do not disable quote-stripping unless the user has a specific reason — it saves tokens.
- Do not leave `allowFrom: []` — the agent will respond to spam.
- Do not set `requireDmarc: "strict"` for mixed-sender inboxes — many legitimate domains don't publish DMARC at all. The default (`"not-fail"`) blocks forgeries without breaking small senders. Move to `"quarantine"` or `"strict"` only when you control the sender set.
- Do not store the password in `openclaw.json` as a plain string — SecretRef with `type: "file"` or `type: "env"` only.
- Do not try to configure Gmail without 2FA — app passwords require it.
