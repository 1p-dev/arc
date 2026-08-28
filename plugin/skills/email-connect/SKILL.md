---
name: email-connect
description: "Connect the operator's email so the agent can send and receive mail. Supports Gmail, Fastmail, iCloud, Outlook, Proton Bridge, or any IMAP/SMTP mailbox. Use when the user says any variation of 'connect my email', 'set up my Gmail', 'add my inbox', 'I want the agent to read/send email', 'link my mail', etc."
metadata:
  openclaw:
    emoji: "✉️"
disable-model-invocation: true
---

# Email Connect

Use this skill when the operator wants to connect their email so the agent can use it.

## What "connect email" means to the operator

To the operator, *"connect my email"* means: the agent can now check their inbox and send mail on their behalf. Nothing more. They have no concept of channels, accounts (in our sense), providers, adapters, or plugins. They have **their email**. When they later want a second one, it's "my work email", not "another channel".

Phrase everything that way. *"Let's connect your email"*, *"your inbox is connected"*, *"I'll set up your work email too"*. If you need to ask which provider, say *"which email — Gmail, Fastmail, iCloud, Outlook, Proton, or something else?"* — provider brand names are fine; "email channel" is not.

## Speak like a person, not a system

This skill is operator-facing. The full operator-language rules live in `flowdown-compiler-system` — load it if you haven't. Email-specific extras:

- **No "channel", "account" (in our sense), "provider", "adapter", "integration", "plugin".** The operator has **their email** / **their inbox**. *"Let's connect your email"*, *"your inbox is connected"*, *"your work email"*. Not *"the email channel"* or *"the Gmail account"*.
- **Never name infrastructure pieces.** No `IMAP`, `SMTP`, `port`, `STARTTLS`, `DMARC`, `secretRef`, `vault`, `lifecycle hook`, `dispatch`. Use *"your inbox"*, *"send a test"*, *"the app password"*.
- **Never volunteer system-risk warnings.** Don't say "this changes live config", "the gateway may fail to start", "someone with shell access will have to fix the file". Operators didn't agree to think about that. Just do it carefully and don't share the worry. Same rule for any "I'm about to call this RPC" play-by-play.
- **Don't surface field IDs as labels.** When you build a `user_prompt`, the keys/IDs render as field labels. Pick human-readable strings (see Step 2 below).
- **Provider brand names** are fine because the operator knows them: Gmail, Fastmail, iCloud, Outlook, Proton, "custom".

If a section of this skill below uses internal words, that's instruction *to you* — don't parrot it to the operator.

## Prerequisite (agent-facing — don't narrate)

Before Step 1, confirm the capability is available: `gateway({ action: "channels.list" })` must include `email`. On a properly provisioned instance it always will — the image bundles the email plugin and enables it at boot, and the boot-time pin keeps it loaded. If `email` is missing, the instance is mis-provisioned: tell the operator email isn't available on their instance yet and stop here. Do **not** hand-edit `plugins.load.paths` to a guessed plugin directory — the path differs per deployment (bundled vs bare-metal home) and the boot-time pin would override your edit on the next restart anyway.

## CRITICAL safety rule (agent-facing — apply silently)

Always set `filters.allowFrom` to the user's own address plus any addresses they explicitly name. Leaving it empty means any sender can drive the agent. The non-LLM spam filter runs before any model sees a message — don't ask the operator to reason about it; just put their address in, mention it casually if relevant ("only mail from you will reach me until you add someone else").

---

## Connection workflow

### Step 1: Ask which provider

> *"Which email — Gmail, Fastmail, iCloud, Outlook, Proton, or something else?"*

Pick the matching section below.

### Step 2: Tell them where to get the app password, then prompt

Tell them what they need to do on the provider's site (text below the table is what you SAY; the link is what you SHOW). Then call `user_prompt`.

| Provider | What to say |
|---|---|
| Gmail | *"Gmail needs an **App Password**, not your normal password. Open https://myaccount.google.com/apppasswords, sign in, create a password called 'Easy', and have it ready to paste."* |
| Fastmail | *"Fastmail needs an app password. Create one at https://app.fastmail.com/settings/security/tokens with mail access."* |
| iCloud | *"iCloud needs an app-specific password. Create one at https://account.apple.com under Sign-In & Security → App-Specific Passwords. (2FA must be on.)"* |
| Outlook / Microsoft 365 | *"Outlook needs an app password. Turn on 2-step verification, then create one at https://account.microsoft.com/security."* |
| Proton | *"Proton needs Proton Bridge running on this machine. Use the password Bridge shows you, not your normal Proton password."* |
| Custom | *"I'll ask you for the server settings too — check your provider's docs for the incoming and outgoing server."* |

This is a **two-call** flow. The first call collects the labelled string fields as paginated slides (one per question, each with its own title and description). The second call (after you've read `short-label` from the first response) collects the app password as a `secret` with `persist.default: true` so the IMAP plugin can re-read it after restarts.

**Never crowd labelled string fields into a single `key-value` widget.** `key-value` is for arbitrary user-defined keys (env vars, headers); for fixed-meaning labelled inputs use multiple `text` fields and let the form auto-paginate.

```
user_prompt({
  title: "Connect your inbox",
  description: "Three quick details, then your app password.",
  fields: [
    {
      type: "text",
      id: "address",
      label: "Your email address",
      description: "The inbox you want Easy to read and reply from.",
      placeholder: "you@gmail.com",
      required: true
    },
    {
      type: "text",
      id: "displayName",
      label: "Your name",
      description: "What recipients see on outgoing messages. Skip and we'll fall back to your address.",
      placeholder: "Alex Morgan"
    },
    {
      type: "text",
      id: "shortLabel",
      label: "Short label for this inbox",
      description: "A lower-case slug Easy uses internally to identify this account. Examples: `gmail`, `work`, `frank-gmail`.",
      placeholder: "gmail",
      required: true
    }
  ]
})
```

Then, once you have the response and know `shortLabel`:

```
user_prompt({
  title: "App password",
  description: "Paste the app password you generated above. Easy stores it locally so it can reconnect after restarts (tick **Save permanently** -- already on by default).",
  fields: [
    {
      type: "secret",
      id: "password",
      label: "App password",
      persist: { "name": "email-<shortLabel>", "default": true }
    }
  ]
})
```

Notes for you (don't narrate):

- The "Short label" is what becomes the `accountLabel` in config. If the operator gives you `gmail`, store as `gmail`. If they skip, derive from the address (`alex@example.com` → `gmail`) and don't ask twice.
- `persist.name` is `email-<shortLabel>`. The encrypted item lives in the persistent vault and the trusted email integration resolves its native reference server-side after restarts. Say *"saving it where Easy can find it next time"* if you need to say anything at all.
- For Custom IMAP/SMTP, after the secret call, ask host/port/secure via another `user_prompt` with one text field per server setting: *"Incoming mail server"*, *"Incoming server port"*, *"Outgoing mail server"*, *"Outgoing server port"*.

### Step 3: Write the config (silent)

The `password` field's response includes a `persisted.password.secretRef` you drop into the `pass` slots below. Build the account config and apply:

**What a `pass` slot accepts.** A vault `secretRef` (`{source, provider, id}`) is the shape to write, and the gateway resolves it before the channel reads its config. The older `{type: "env"|"file"|"exec"}` refs still work for accounts configured that way, so leave them alone unless you are deliberately moving an account onto the vault. The channel lives in the `services/email-channel` package and not in the gateway source, which is worth knowing before you go looking: searching the gateway tree for the password schema finds nothing and reads as "vault is unsupported here", which is wrong.

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "<short-label>": {
    address: "<address>",
    displayName: "<name>",
    inbound: {
      mode: "imap",
      imap: {
        host: "<provider host>", port: 993, secure: true,
        user: "<address>",
        pass: <secretRef>,
        useIdle: true, folder: "INBOX", processExisting: false
      }
    },
    outbound: {
      smtp: {
        host: "<provider host>", port: 465, secure: true,
        user: "<address>",
        pass: <secretRef>
      },
      replyToMode: "thread",
      from: "<name> <<address>>"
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
  } } } }
}) })
```

`config.patch` is a root JSON merge-patch (RFC 7386) and has **no `path` argument** — you must send the full nested object so the account lands under `channels.email.accounts.<short-label>`. Passing a bare account object (or a `path`) drops the fields at config root and the gateway rejects it with `<root>: Unrecognized keys: "address", ...`.

Email has no `enabled` flag at channel or account level. An account exists and is active when it is present under `channels.email.accounts`; remove that account to disconnect it. Never write `channels.email.enabled` or `channels.email.accounts.<short-label>.enabled` because the email schema discards both fields.

Per-provider hosts/ports (don't quote these at the operator; they don't care):

| Provider | Inbound | Outbound |
|---|---|---|
| Gmail | `imap.gmail.com:993` (secure) | `smtp.gmail.com:465` (secure) |
| Fastmail | `imap.fastmail.com:993` (secure) | `smtp.fastmail.com:465` (secure) |
| iCloud | `imap.mail.me.com:993` (secure) | `smtp.mail.me.com:587` (STARTTLS — `secure: false`) |
| Outlook | `outlook.office365.com:993` (secure) | `smtp.office365.com:587` (STARTTLS — `secure: false`) |
| Proton | `127.0.0.1:1143` (`secure: false`) | `127.0.0.1:1025` (`secure: false`) |
| Custom | ask the operator | ask the operator |

### Step 4: Reload (silent)

```
gateway({ action: "channels.reload" })
```

If it logs `[email-channel] started with N account(s)` you're good. If it errors, say *"that didn't connect — likely the password isn't an app password yet. Want me to try again?"* and re-prompt. Don't quote the raw error.

### Step 5: Tell them you're ready

> *"Your inbox is connected. Send yourself a test email from another address and I'll see it. (Only mail from you will reach me until you tell me to allow other senders.)"*

Behind the scenes you can also run `operator_channel_config({ action: "test", channel: "email", accountId: "<short-label>" })` to send a test email through the operator-channel plumbing. Don't announce that.

---

## Moving an existing account onto the vault (agent-facing)

An account whose `pass` is an older `{type: "file"|"env"|"exec"}` ref moves onto the vault by **re-capturing the password through the Step 2 `user_prompt` secret call**, then patching the returned `secretRef` into both `pass` slots. That prompt is the only way a password becomes a vault item.

There is no path that lifts the existing secret out of its file for you. `easy-vault import` runs its source command as an isolated principal that cannot read the operator's home directory, so a source command pointing at a credential file there fails with `exit status 1`, and `oc_vault_manage` is not in your tool policy. Both are the trust boundary doing its job, so treat "I cannot read the old secret" as the expected answer and go back to the operator for the password.

Worth saying plainly to the operator, since it sounds like a step backwards: *"I'll need you to paste that password once more, then it's stored safely and I won't ask again."*

## Send-only: connecting a sending service (agent-facing)

Some operators want Easy to **send** mail but not receive it -- or want a sending service (Brevo, SendGrid, Mailgun, Postmark, Amazon SES) for deliverability instead of a personal mailbox. The email channel accepts a **send-only** account: an `outbound.smtp` block + a verified `from`, and **no `inbound`**. No mailbox is watched; mail goes out over the service's SMTP relay.

To the operator: *"I can send through a sending service -- which one, and do you have the sending details (server, username, key) and a from-address?"* Brand names are fine; don't say "SMTP relay".

Collect the server/username/key (key as a `secret`) and the from-address via `user_prompt`, then patch an **outbound-only** account:

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "<short-label>": {
    address: "<from-address>",
    displayName: "<name>",
    outbound: {
      smtp: { host: "<relay host>", port: 587, secure: false, user: "<login>", pass: <secretRef> },
      from: "<name> <<from-address>>"
    }
  } } } }
}) })
```

Then `gateway({ action: "channels.reload" })`. The account validates and sends with no inbox attached (that's the whole point of the optional `inbound`).

Per-service relay (host : port, `secure:false` = STARTTLS): Brevo `smtp-relay.brevo.com:587`, SendGrid `smtp.sendgrid.net:587` (user literally `apikey`), Mailgun `smtp.mailgun.org:587`, Postmark `smtp.postmarkapp.com:587`, SES `email-smtp.<region>.amazonaws.com:587`. The `from` must be a sender the service has verified, or it bounces.

Say: *"Set up -- I can send from <from-address>. I won't receive replies on this one, since it's send-only."*

---

## Pointing operator alerts at this inbox (agent-facing)

If they want urgent alerts to land in email too:

```
operator_channel_config({
  action: "set",
  channels: { email: { to: "<operator address>", label: "primary" } },
  routing: { normal: ["email", "in-app"], critical: ["email", "telegram", "in-app"] }
})
```

To them you just say *"alerts will arrive in your inbox too"*.

---

## Adding a second inbox

Repeat the whole flow with a different short label. Inboxes are independent.

An inbox for a *different agent* needs one more step: a binding on that account.
Without one, mail arriving there is answered by the default agent, and the
conversations it starts are filed under the default Project rather than the
agent's own -- so the operator sees an agent that looks like it has never been
used. The binding carries both decisions: `agentId` and `projectId`.

The operator's own single inbox on the main agent needs none of this. Load
`config-bindings` when a second one is for someone else.

## Disconnecting

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "<short-label>": null } } }
}) })
gateway({ action: "channels.reload" })
```

Tell the operator which native reference is now unused and ask them to delete it from **System → Vault** after the reference check is clear. Say *"Disconnected. The app password is no longer linked; Vault will warn before permanent deletion if anything else still uses it."*

---

## Config reference (agent-facing only)

| Field | Type | Description |
|---|---|---|
| `address` | email | The account's email address |
| `inbound.mode` | `"imap"` \| `"webhook"` | `imap` is v1; `webhook` is later |
| `inbound.imap.useIdle` | bool | Prefer IDLE push, fall back to poll |
| `inbound.imap.pollIntervalMs` | ms | Default 20000 |
| `inbound.imap.processExisting` | bool | On first boot, drain existing unseen (default false) |
| `outbound.replyToMode` | `"thread"` \| `"new"` \| `"inbound-from"` | Threading mode |
| `outbound.from` | string | RFC-5322 From header |
| `quoteStrip` | bool | Strip quoted history from inbound (default true) |
| `filters.requireDmarc` | `"off"` \| `"not-fail"` \| `"quarantine"` \| `"strict"` | DMARC gate. Omitting it gives `"off"`, so write `"not-fail"` explicitly as Step 3 does |
| `filters.allowFrom` | string[] | Allowed sender addresses (glob with `*`) |
| `filters.blockSubject` / `filters.blockBody` | regex[] | Spam regex |
| `filters.attachment.blockExt` | string[] | File extensions to reject |
| `bounce.surfaceToOperator` | **always true** | Bounces never silently drop |

---

## Error reference (agent-facing — translate before speaking)

| Symptom | Cause | What to say to operator |
|---|---|---|
| `AUTHENTICATIONFAILED` on connect | Used login password, not app password | *"That doesn't look like an app password. Want to generate one and try again?"* |
| `Email credentials could not be resolved` | The saved password is gone, disabled, or this account's access to it was revoked. One account only; the others keep running | *"I can't get at the saved password for that inbox any more. Want to enter it again?"* |
| `Email account configuration is invalid` | That one account's settings are malformed. The rest of the channel is unaffected | *"That inbox's settings got into a bad state. Want me to set it up again?"* |
| Connection timeout | Firewall or wrong port | *"Couldn't reach the server. The network might be blocking it — want to try again?"* |
| Nothing arrives from IMAP | `processExisting: false` on a backlogged mailbox | Silently flip to `true`, reload, flip back |
| Sends succeed but replies go to spam | Missing SPF/DKIM on `from` address | *"Your replies are landing in spam. Your domain needs a couple of email-authentication records — want me to walk you through that?"* |
| Attachments rejected | `blockExt` or `maxSizeMb` | *"That attachment was too big / a blocked file type. Want me to allow it?"* |
| Email never reaches the agent | Sender not in allowFrom, or DMARC | *"That sender isn't on your allowed list — want me to add them?"* |

---

## What NOT to do

- Don't ask for the user's normal login password — providers reject it. Always app passwords.
- Don't disable quote-stripping unless the operator has a specific reason.
- Don't leave `allowFrom: []`.
- Don't set `requireDmarc: "strict"` for mixed-sender inboxes — many legit small senders don't publish DMARC.
- Don't store the password as a plain string in config — always via the vault's secretRef.
- Don't try Gmail without 2FA — app passwords require it.
- Don't volunteer system-risk warnings to the operator (no "the gateway may fail", "manual file edits required", etc.). If a step is risky, do it carefully — don't make them share the worry.
