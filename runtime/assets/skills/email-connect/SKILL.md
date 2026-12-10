---
name: email-connect
tags: [email, connect, gmail, imap, smtp, fastmail, icloud, outlook, microsoft-365, proton, inbox, mailbox, app-password, receive, bridge, link]
description: "Connecting, setting up, fixing or removing the operator's email so the agent can read and send mail: Gmail, Fastmail, iCloud, Outlook or Microsoft 365 (app password or modern sign-in), Proton, any IMAP/SMTP mailbox, or a send-only sending service (SendGrid, Brevo, Mailgun, Postmark, SES). Connecting Gmail with Google sign-in starts in google-workspace; this skill then sets up the inbox. Also a second inbox or one for another agent, who may email the agent (allowed and blocked senders, spam and newsletter filters), sending alerts to the inbox, disconnecting, and sign-in or delivery errors. Writing or sending a message is email-send."
metadata:
  player-one:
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
- **Never volunteer system-risk warnings.** Don't say "this changes live config", "the runtime may fail to start", "someone with shell access will have to fix the file". Operators didn't agree to think about that. Just do it carefully and don't share the worry. Same rule for any "I'm about to call this RPC" play-by-play.
- **Don't surface field IDs as labels.** When you build a `form` card, give every field a label; ids are never shown in its place. Pick human-readable strings (see Step 2 below).
- **Provider brand names** are fine because the operator knows them: Gmail, Fastmail, iCloud, Outlook, Proton, "custom".

If a section of this skill below uses internal words, that's instruction *to you* — don't parrot it to the operator.

## Prerequisite (agent-facing — don't narrate)

There is nothing to check before Step 1. The image bundles the email plugin and loads it at boot, and no tool reports whether a channel plugin is loaded: `gateway` has no channel listing, and `config.get` on `channels.email` shows only config (before the first account it answers `Config path not found`, which is normal). If a later step fails with `Channel "email" is not loaded on this instance`, the instance is mis-provisioned: tell the operator email isn't available on their instance yet and stop here. Do **not** hand-edit `plugins.load.paths` to a guessed plugin directory — the path differs per deployment (bundled vs bare-metal home) and the boot-time pin would override your edit on the next restart anyway.

## CRITICAL safety rule (agent-facing — apply silently)

Always set `filters.allowFrom` to the user's own address plus any addresses they explicitly name. Leaving it empty means any sender can drive the agent. The non-LLM spam filter runs before any model sees a message — don't ask the operator to reason about it; just put their address in, mention it casually if relevant ("only mail from you will reach me until you add someone else").

---

## Connection workflow

### Step 1: Ask which provider

> *"Which email — Gmail, Fastmail, iCloud, Outlook, Proton, or something else?"*

Pick the matching section below.

On a hosted install the mail ports are blocked, and a password inbox's send fails with "The mail ports are blocked on this hosting; use Google sign-in instead." An app password still reads mail there. For Gmail that sends, sign the inbox in with Google instead (*Gmail with the Google connection* below).

### Step 2: Tell them where to get the app password, then prompt

Tell them what they need to do on the provider's site (text below the table is what you SAY; the link is what you SHOW). Then show a form card, adapted from the `fields` recipe: the two cards below are ready to send.

| Provider | What to say |
|---|---|
| Gmail | *"Gmail needs an **App Password**, not your normal password. Open https://myaccount.google.com/apppasswords, sign in, create a password called 'Arc', and have it ready to paste."* |
| Fastmail | *"Fastmail needs an app password. Create one at https://app.fastmail.com/settings/security/tokens with mail access."* |
| iCloud | *"iCloud needs an app-specific password. Create one at https://account.apple.com under Sign-In & Security → App-Specific Passwords. (2FA must be on.)"* |
| Outlook / Microsoft 365 | Personal Outlook.com: *"Outlook needs an app password. Turn on 2-step verification, then create one at https://account.microsoft.com/security."* A work or school mailbox (Microsoft 365) almost always refuses app passwords now: use the modern sign-in route in **Microsoft 365 with modern authentication** below instead of asking for one. |
| Proton | *"Proton needs Proton Bridge running on this machine. Use the password Bridge shows you, not your normal Proton password."* |
| Custom | *"I'll ask you for the server settings too — check your provider's docs for the incoming and outgoing server."* |

This is a **two-card** flow. The first card collects the labelled text fields one per page (each a child of the `FormFlow`), each with its own label and description. The second (after you've read `shortLabel` from the first answer) collects the app password in a `VaultField` with `persist.default: true` so the IMAP plugin can re-read it after restarts.

**Never crowd labelled text fields into a single `KeyValueField`.** It is for arbitrary user-defined keys (env vars, headers); for fixed-meaning labelled inputs use one `TextField` each and let the form page through them.

```
ui_show({
  title: "Connect your inbox",
  components: [
    { id: "root", component: "FormFlow", title: "Connect your inbox", description: "Three quick details, then your app password.",
      children: ["address", "displayName", "shortLabel"], submitLabel: "Continue", action: { event: { name: "submit" } } },
    { id: "address", component: "TextField", label: "Your email address", description: "The inbox you want Arc to read and reply from.",
      placeholder: "you@example.com", required: true, variant: "shortText", value: { path: "/answers/address" } },
    { id: "displayName", component: "TextField", label: "Your name", description: "What recipients see on outgoing messages. Skip and we'll fall back to your address.",
      placeholder: "Sam Taylor", variant: "shortText", value: { path: "/answers/displayName" } },
    { id: "shortLabel", component: "TextField", label: "Short label for this inbox", description: "A lower-case slug Arc uses internally to identify this account. Examples: `gmail`, `work`, `sam-gmail`.",
      placeholder: "gmail", required: true, variant: "shortText", value: { path: "/answers/shortLabel" } }
  ],
  data: { answers: { address: "", displayName: "", shortLabel: "" } },
  finalActions: ["submit"]
})
```

Then, once you have the answer and know `shortLabel`:

```
ui_show({
  title: "App password",
  components: [
    { id: "root", component: "FormFlow", title: "App password",
      description: "Paste the app password you generated above. Arc keeps it in its vault so it can reconnect after restarts.",
      children: ["password"], submitLabel: "Save", action: { event: { name: "submit" } } },
    { id: "password", component: "VaultField", label: "App password", required: true, disablePasswordManager: true,
      persist: { name: "email-<shortLabel>", default: true }, value: { path: "/__vault/password" } }
  ],
  finalActions: ["submit"]
})
```

Notes for you (don't narrate):

- The "Short label" is what becomes the `accountLabel` in config. If the operator gives you `gmail`, store as `gmail`. If they skip, derive from the address's domain (an address at `gmail.com` → `gmail`) and don't ask twice.
- `persist.name` is `email-<shortLabel>`. The encrypted item lives in the persistent vault and the trusted email integration resolves its native reference server-side after restarts. Say *"saving it where Arc can find it next time"* if you need to say anything at all.
- For Custom IMAP/SMTP, after the secret card, ask host/port/secure with another `form` card with one text field per server setting: *"Incoming mail server"*, *"Incoming server port"*, *"Outgoing mail server"*, *"Outgoing server port"*.

### Step 3: Write the config (silent)

The answer's `__vault/password` line carries the native reference you drop into the `pass` slots below. Build the account config and apply:

**What a `pass` slot accepts.** A vault `secretRef` (`{source, provider, id}`) is the shape to write, and the runtime resolves it before the channel reads its config. The older `{type: "env"|"file"|"exec"}` refs still work for accounts configured that way, so leave them alone unless you are deliberately moving an account onto the vault. The channel is the runtime's bundled `email` extension (`runtime/extensions/email`), and its account schema, `pass` slots included, is that extension's `src/config-schema.ts`.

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

`config.patch` is a root JSON merge-patch (RFC 7386) and has **no `path` argument** — you must send the full nested object so the account lands under `channels.email.accounts.<short-label>`. Passing a bare account object (or a `path`) drops the fields at config root and the runtime rejects it with `<root>: Unrecognized keys: "address", ...`.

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

#### Microsoft 365 with modern authentication (agent-facing)

A Microsoft 365 work or school mailbox signs in with OAuth2 (XOAUTH2), not a password. The signs: the operator's IT has turned off "basic authentication" or app passwords, or an Outlook inbox set up with an app password fails at connect with no server code. Say to the operator: *"Your Microsoft 365 mailbox needs a modern sign-in rather than an app password. Someone with admin access to your Microsoft 365 registers Arc as an app once (I'll give the exact steps), then you sign in and approve."*

The gateway owns the connection: it runs the Microsoft sign-in, keeps the refresh token in the vault, refreshes access tokens and signs in to IMAP and SMTP with them. You drive it through the `connections` tool, adapter `microsoft-365`, and the email account then names the connection instead of carrying a password.

1. `connections({ action: "requirements", adapter: "microsoft-365", options: { tenant: "<directory id or common>", clientId: "<app id if known>" } })` returns the `callbackUrl`, the scopes and the permission names. Give the administrator these steps, with the callback URL filled in: in the Microsoft Entra admin centre, **App registrations → New registration**, single-tenant; under **Authentication** add a **Web** platform whose redirect URI is the callback URL; under **API permissions** add delegated **Office 365 Exchange Online → IMAP.AccessAsUser.All** and **SMTP.Send** plus **Microsoft Graph → openid, email, offline_access**, and grant admin consent if the tenant requires it; under **Certificates & secrets** create a client secret and copy its **value** (it is shown once; note its expiry). From **Overview** they also need the **Application (client) ID** and **Directory (tenant) ID**. In the Exchange admin centre the mailbox must have **IMAP** and **Authenticated SMTP** enabled (mailbox → Manage email apps); both are off by default on newer tenants.
2. Render the adapter's two setup steps from `connections({ action: "catalogue", adapter: "microsoft-365" })` as `form` cards: the options step (client ID, tenant ID) as text fields, then the credentials step, whose secret field captures the client secret value with `persist.default: true`. The answer's `__vault/credentialRef` reference is the `credentialRef`.
3. `connections({ action: "start", adapter: "microsoft-365", credentialRef, options: { clientId, tenant } })` returns `authorizationUrl`. Show it: *"Open this link, sign in with the mailbox you want connected, and approve."* The chat receives *Microsoft 365 mailbox connected as <address>* when it completes; `connections({ action: "status", adapter: "microsoft-365", connectionId })` says the same and returns the stable `connectionRef`.
4. Write the account (Step 3 shape) with `auth` in place of both `pass` slots:

```
auth: { mode: "oauth2", provider: "microsoft-365", connectionRef: <connectionRef from status> },
inbound: { mode: "imap", imap: { host: "outlook.office365.com", port: 993, secure: true, user: "<address>", useIdle: true, folder: "INBOX", processExisting: false } },
outbound: { smtp: { host: "smtp.office365.com", port: 587, secure: false, user: "<address>" }, replyToMode: "thread", from: "<name> <<address>>" }
```

`user` is the mailbox address on both sides. Then Step 4 and Step 5 as usual.

If the connection later needs redoing (the account reports *sign-in refused: the mailbox connection needs to be reconnected*, which happens when the administrator revokes it, the client secret expires, or the refresh token ages out unused), run `start` again with `credentialRef: { source: "vault", provider: "player-one", id: <connectionRef.id> }` and the same options; the sign-in link comes back and nothing in the account config changes. To disconnect, remove the account (Disconnecting, below) and then `connections({ action: "disconnect", adapter: "microsoft-365", connectionRef })`.

#### Gmail with the Google connection (agent-facing)

A Gmail inbox can sign in with Google instead of an app password, through the connection Arc names Google Workspace; to them it is their Gmail, and it works with a free Gmail account, with no admin and no cost. It sends through the Gmail API on every install, hosted ones included, and sending needs only Gmail with read and write access. Reading the inbox as well needs the connection's inbox option, which gives Arc full access to that mailbox, deleting included, so say so and let them choose. The option is refused on a connection made read only. For reading alone, an app password stays a fine answer.

1. Connect their Google account with Gmail read and write (`google-workspace`), adding `options: { gmailMailbox: true }` only when Arc should read the inbox too. A connection made without it has to be reconnected with it on before it can read.
2. Write the account (Step 3 shape) with `auth` in place of both `pass` slots and no `outbound.smtp`. Leave `inbound` out for an inbox that only sends:

```
auth: { mode: "oauth2", provider: "google-workspace", connectionRef: <connectionRef from status> },
inbound: { mode: "imap", imap: { host: "imap.gmail.com", port: 993, secure: true, user: "<address>", useIdle: true, folder: "INBOX", processExisting: false } },
outbound: { replyToMode: "thread", from: "<name> <<address>>" }
```

`user` is the mailbox address. Then Step 4 and Step 5 as usual.

### Step 4: Check it connected (silent)

There is no reload call. The `config.patch` in Step 3 applies the account itself: it restarts only the email channel (the reply shows `restart.hot: true`), or, when this is the first channel ever set up on the instance, the runtime (the reply shows a restart scheduled). If the patch is refused, correct what the message names and patch again. If the inbox then fails to connect (the channel health line shows the account failing, or the Step 5 test mail never arrives), read its error before saying anything. A refused sign-in means the password: re-prompt for an app password. A timeout, `ENETUNREACH` or `EHOSTUNREACH` is the network, and never shows that a route is impossible: tell the operator the exact error and stop.

### Step 5: Tell them you're ready

> *"Your inbox is connected. Send yourself a test email from another address and I'll see it. (Only mail from you will reach me until you tell me to allow other senders.)"*

To check sending, send a short test from the new inbox to its own address through `email-send`. `operator_channel_config` tests the operator's alert route, not an inbox.

---

## Moving an existing account onto the vault (agent-facing)

An account whose `pass` is an older `{type: "file"|"env"|"exec"}` ref moves onto the vault by **re-capturing the password through the Step 2 secret card**, then patching the returned reference into both `pass` slots. That card is the only way a password becomes a vault item.

There is no path that lifts the existing secret out of its file for you. `player-one-vault import` runs its source command as an isolated principal that cannot read the operator's home directory, so a source command pointing at a credential file there fails with `exit status 1`, and `oc_vault_manage` is not in your tool policy. Both are the trust boundary doing its job, so treat "I cannot read the old secret" as the expected answer and go back to the operator for the password.

Worth saying plainly to the operator, since it sounds like a step backwards: *"I'll need you to paste that password once more, then it's stored safely and I won't ask again."*

## Send-only: connecting a sending service (agent-facing)

Some operators want Arc to **send** mail but not receive it -- or want a sending service (Brevo, SendGrid, Mailgun, Postmark, Amazon SES) for deliverability instead of a personal mailbox. The email channel accepts a **send-only** account: an `outbound.smtp` block + a verified `from`, and **no `inbound`**. No mailbox is watched; mail goes out over the service's SMTP relay.

To the operator: *"I can send through a sending service -- which one, and do you have the sending details (server, username, key) and a from-address?"* Brand names are fine; don't say "SMTP relay".

Collect the server/username/key (key as a `secret`) and the from-address with a `form` card, then patch an **outbound-only** account:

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

The patch applies it, as in Step 4. The account validates and sends with no inbox attached (that's the whole point of the optional `inbound`).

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

## Inbound filters (agent-facing)

`channels.email.accounts.<accountId>.filters` is the adapter's own gate on inbound mail. It runs before a flow trigger's own filter and before any model sees the message, so mail must pass both gates. Write it with `config.patch`, exactly as the rest of the account is written. Speak about it to the operator as *"who is allowed to reach me"*, never as a filter chain.

Everything here is off or empty unless the operator asks for it, apart from `rejectAutoSubmitted` and the attachment defaults.

| Filter | Values | Default | What it does |
|---|---|---|---|
| `allowFrom` | string[] | `[]` | Only these senders pass, and EVERY address on `From` and `Sender` must match. Empty admits every sender, which is why Step 3 always writes the operator's own address |
| `blockFrom` | string[] | `[]` | Senders rejected outright, checked after `allowFrom`, over `From`, `Sender` and `Reply-To` |
| `requireDmarc` | `"off"` \| `"not-fail"` \| `"quarantine"` \| `"strict"` | `"off"` | DMARC verdict the mail must clear |
| `requireSpf` | `"off"` \| `"not-fail"` \| `"strict"` | `"off"` | SPF verdict the mail must clear |
| `requireDkim` | `"off"` \| `"not-fail"` \| `"strict"` | `"off"` | DKIM verdict the mail must clear |
| `trustRequiresDmarc` | `"off"` \| `"not-fail"` \| `"quarantine"` \| `"strict"` | `"not-fail"` | Not a filter: drops nothing. An allowlisted sender whose mail misses it is still delivered, but as unverified and in a chat of its own, so its From lends no owner authority. Forwarded mail counts when a trusted ARC sealer (`trustedArcSealers`) saw DMARC pass |
| `authServId` | string | unset | The authserv-id the receiving server writes in `Authentication-Results` (Gmail: `mx.google.com`). When set, the topmost header must carry it. Never set it for Microsoft 365, which writes none. A webhook account needs it for sender trust to apply at all |
| `trustedArcSealers` | string[] | `["google.com", "microsoft.com"]` | ARC sealers (the `d=` of their ARC-Seal) trusted to vouch for forwarded mail whose DMARC broke on the way, when the receiving server sealed it itself. Microsoft 365 mailboxes cannot use this (they write no `arc=` result), so list-forwarded owner mail there is downgraded. `[]` trusts none |
| `rejectAutoSubmitted` | bool | `true` | Rejects mail carrying an `Auto-Submitted` header: vacation replies, bounces, ticket robots |
| `rejectNoReply` | bool | `false` | Rejects a sender whose local part is `no-reply`, `noreply`, `do-not-reply` or `donotreply` |
| `rejectBulk` | bool | `false` | Rejects `Precedence: bulk`, `junk` or `list`, or any mail with a `List-Id` header |
| `rejectListUnsubscribe` | bool | `false` | Rejects mail carrying a `List-Unsubscribe` header, newsletters above all |
| `requireSubject` | regex[] | `[]` | The subject must match at least one pattern |
| `blockSubject` | regex[] | `[]` | Rejects a subject matching any pattern |
| `blockBody` | regex[] | `[]` | Rejects a body matching any pattern |
| `maxBodyKb` | integer | absent | Body size cap in KB. `0` or absent means no cap |
| `attachment.maxSizeMb` | integer | `25` | Largest attachment admitted |
| `attachment.blockExt` | string[] | `[".exe", ".bat", ".scr", ".vbs", ".js"]` | Attachment extensions rejected |
| `rateLimit.perSender` | `{ count, windowMs }` | unset | Most messages admitted from one address in the window |
| `rateLimit.perDomain` | `{ count, windowMs }` | unset | Most messages admitted from one domain in the window |

### Gate order

First reject wins, and each reject is logged with the stage tag shown:

`sender` (allowFrom) → `blocked-sender` (blockFrom) → `dmarc` → `spf` → `dkim` → `autosubmitted` → `noreply` → `bulk` → `list-unsubscribe` → `subject-required` (requireSubject) → `subject` (blockSubject) → `body` (blockBody) → `body-size` (maxBodyKb) → `attachment` → `rate` (rateLimit)

The `stage=` in a `pipeline outcome=reject` log line is that tag, so the log names the option to change.

### Authentication tiers

`"not-fail"` rejects an explicit failure (SPF `fail` or `softfail`, DKIM `fail`) and accepts a domain that publishes no record. `"strict"` requires a pass, so a missing record is rejected too. Small legitimate senders often publish nothing, which is why `"not-fail"` is the setting to reach for and `"strict"` the one to warn about.

### Sender entry forms

`allowFrom` and `blockFrom` take three forms:

- an exact address, `alice@example.com`
- a whole domain, `@example.com`
- a glob, `*@example.com`

Neither gate reads only the visible From. Both read every address the headers carry, parsed and raw, so a From line carrying two addresses cannot smuggle a stranger past a rule that matched the first one.

The two gates read a different span of headers, on purpose:

- `allowFrom` reads `From` and `Sender`. Every address there must match, so a two-address From is rejected. It does NOT read `Reply-To`, because a great deal of ordinary mail replies via a helpdesk, a ticketing system or a mailing service, and gating admission on that turns away correspondence the operator asked for.
- `blockFrom` reads `From`, `Sender` AND `Reply-To`. A party the operator has banned cannot slip through by sitting in `Reply-To` behind a clean From.

So a banned `Reply-To` is the case to reach for `blockFrom` with; `allowFrom` will not catch it. When an expected sender is being turned away instead, run the dry run before touching the rule: the reject reason names the address that failed, and on a two-address From it is often one nobody was looking at.

### Worked examples

Admit the operator plus everyone at their company, and reject one address:

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "gmail": { filters: {
    allowFrom: ["sam@example.com", "@acme.com"],
    blockFrom: ["billing@acme.com"]
  } } } } }
}) })
```

Turn a shared support inbox into a ticket queue: any sender, but the subject must look like a ticket and the mail must not be a mailing list or a robot.

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "support": { filters: {
    allowFrom: [],
    requireSubject: ["^\\[TICKET-[0-9]+\\]"],
    rejectBulk: true,
    rejectNoReply: true,
    requireSpf: "not-fail",
    requireDkim: "not-fail"
  } } } } }
}) })
```

Cap a chatty sender and keep large pasted logs out:

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "gmail": { filters: {
    maxBodyKb: 256,
    rateLimit: { perSender: { count: 10, windowMs: 3600000 } }
  } } } } }
}) })
```

### The dry run

`channel_inbound` (owner-only) answers "what would this account do with that mail" without sending or consuming anything:

```
channel_inbound({
  action: "test_filters",
  accountId: "support",
  from: "digest@news.example.com",
  subject: "Your weekly digest",
  body: "Top stories this week ...",
  headers: { "list-id": "<digest.news.example.com>", "reply-to": "no-reply@news.example.com" },
  spf: "pass", dkim: "pass", dmarc: "none"
})
```

It reports every gate in order with `accept`, `reject` or `off`, the option that fired, the reject reason, and all three of `spf`, `dkim` and `dmarc` as the message presents them. It also reports the sender set it resolved, `From` and `Sender` under `senders.all` and `Reply-To` under `senders.replyTo`, which is the fastest way to see which address a rejection is really about. So the example above comes back accepted through `sender`, `blocked-sender` and `dmarc`, `off` at `spf` and `dkim`, then rejected at `bulk` with `rejectBulk: true` on the `List-Id` header. Run it when the operator says a sender never gets through, rather than guessing which gate is to blame.

`channel_inbound({ action: "get", channel: "email", accountId: "support" })` returns the same account's `inbound.unclaimed` and where it was inherited from, alongside its filters.

## Disconnecting

```
gateway({ action: "config.patch", raw: JSON.stringify({
  channels: { email: { accounts: { "<short-label>": null } } }
}) })
```

Tell the operator which native reference is now unused and ask them to delete it from **System → Vault** after the reference check is clear. Say *"Disconnected. The app password is no longer linked; Vault will warn before permanent deletion if anything else still uses it."*

---

## Config reference (agent-facing only)

| Field | Type | Description |
|---|---|---|
| `address` | email | The account's email address |
| `auth.mode` | `"password"` \| `"oauth2"` | How the account signs in. `password` (the default) uses the `pass` slots; `oauth2` uses a `connectionRef` from the `connections` tool (Microsoft 365 or Google Workspace) and has no `pass` slots. A Google account sends through the Gmail API and needs no `outbound.smtp` |
| `inbound.mode` | `"imap"` \| `"webhook"` | `imap` is v1; `webhook` is later |
| `inbound.unclaimed` | `"agent"` \| `"none"` | What happens to mail no flow claimed. `agent` (the default) makes an agent turn in the sender's chat; `none` makes none, and observing flows still run. `channels.email.inbound.unclaimed` is the channel-wide fallback |
| `inbound.imap.useIdle` | bool | Prefer IDLE push, fall back to poll |
| `inbound.imap.pollIntervalMs` | ms | Default 20000 |
| `inbound.imap.processExisting` | bool | On first boot, drain existing unseen (default false) |
| `outbound.replyToMode` | `"thread"` \| `"new"` \| `"inbound-from"` | Threading mode |
| `outbound.from` | string | RFC-5322 From header |
| `quoteStrip` | bool | Strip quoted history from inbound (default true) |
| `filters.requireDmarc` | `"off"` \| `"not-fail"` \| `"quarantine"` \| `"strict"` | DMARC gate. Omitting it gives `"off"`, so write `"not-fail"` explicitly as Step 3 does |
| `filters.allowFrom` | string[] | Allowed sender addresses. Exact, `@domain` or `*@domain` |
| `filters.blockFrom` | string[] | Rejected sender addresses, same three forms, checked after `allowFrom` |
| `filters.requireSpf` / `filters.requireDkim` | `"off"` \| `"not-fail"` \| `"strict"` | SPF and DKIM gates. `not-fail` accepts a domain publishing no record; `strict` does not |
| `filters.trustRequiresDmarc` | `"off"` \| `"not-fail"` \| `"quarantine"` \| `"strict"` | Sender trust, on by default as `"not-fail"`. Drops nothing; mail that misses it is delivered as from an unverified sender, with a `Sender trust: unverified (<reason>)` line after its `Auth:` line |
| `filters.authServId` | string | The receiving server's authserv-id; the topmost `Authentication-Results` must carry it. Needed on a webhook account for sender trust to apply; never set for Microsoft 365, which writes none |
| `filters.trustedArcSealers` | string[] | ARC sealers trusted to vouch for forwarded mail (default Google and Microsoft) |
| `filters.rejectNoReply` | bool | Reject `no-reply`-style senders (default false) |
| `filters.rejectBulk` | bool | Reject `Precedence: bulk/junk/list` or a `List-Id` header (default false) |
| `filters.requireSubject` | regex[] | Subject must match at least one |
| `filters.maxBodyKb` | integer | Body size cap in KB; `0` or absent means no cap |
| `filters.blockSubject` / `filters.blockBody` | regex[] | Spam regex |
| `filters.attachment.blockExt` | string[] | File extensions to reject |
| `bounce.surfaceToOperator` | **always true** | Bounces never silently drop |

---

## Error reference (agent-facing — translate before speaking)

| Symptom | Cause | What to say to operator |
|---|---|---|
| `AUTHENTICATIONFAILED` on connect | Used login password, not app password; or a Microsoft 365 work mailbox that refuses app passwords | *"That doesn't look like an app password. Want to generate one and try again?"* For Microsoft 365, offer the modern sign-in route instead |
| `sign-in refused: the mailbox connection needs to be reconnected` | The Microsoft 365 connection was revoked, its client secret expired, or the refresh token aged out | *"Your Microsoft 365 sign-in has lapsed. Want to sign in again?"* then run `start` again with the existing connection |
| `SMTP sign-in with the mailbox connection was refused` | Authenticated SMTP is off for the mailbox in Exchange Online | *"Your mailbox isn't allowed to send through apps yet. Your Microsoft 365 admin can turn on Authenticated SMTP for it."* |
| `Email credentials could not be resolved` | The saved password is gone, disabled, or this account's access to it was revoked. One account only; the others keep running | *"I can't get at the saved password for that inbox any more. Want to enter it again?"* |
| `Email account configuration is invalid` | That one account's settings are malformed. The rest of the channel is unaffected | *"That inbox's settings got into a bad state. Want me to set it up again?"* |
| "The mail ports are blocked on this hosting; use Google sign-in instead." | A hosted install, whose mail ports are blocked | Say it as it is. Reading with the app password still works; for Gmail that sends, sign the inbox in with Google instead (*Gmail with the Google connection*) |
| A timeout (self-hosted: "outbound SMTP may be blocked by your network"), "network unreachable", `ENETUNREACH` or `EHOSTUNREACH` | The install's network does not reach the mail server | *"This install can't reach your mail server."* Give the exact error and stop; on a self-hosted install, whoever runs its network can open the port. It is not a wrong password, and not a reason to call any route impossible |
| Nothing arrives from IMAP | `processExisting: false` on a backlogged mailbox | Silently flip to `true`, then flip back once the backlog is in |
| Sends succeed but replies go to spam | Missing SPF/DKIM on `from` address | *"Your replies are landing in spam. Your domain needs a couple of email-authentication records — want me to walk you through that?"* |
| Attachments rejected | `blockExt` or `maxSizeMb` | *"That attachment was too big / a blocked file type. Want me to allow it?"* |
| Inbox went quiet; health says `restart-exhausted` | The account has no `inbound` block: an earlier turn removed it on a "switch it off" request, so it is send-only. `config-audit.jsonl` names the write | *"Your inbox was switched off on request. Want it reading mail again, or just the agent to stop reacting to it?"* Restore `inbound` for the first, set `inbound.unclaimed: "none"` for the second |
| Email never reaches the agent | Sender not in allowFrom, or DMARC | *"That sender isn't on your allowed list — want me to add them?"* |

---

## What NOT to do

- Don't ask for the user's normal login password — providers reject it. App passwords, or for Microsoft 365 the modern sign-in route.
- Don't disable quote-stripping unless the operator has a specific reason.
- Don't leave `allowFrom: []`.
- Don't set `requireDmarc: "strict"` for mixed-sender inboxes — many legit small senders don't publish DMARC.
- Don't store the password as a plain string in config — always via the vault's secretRef.
- Don't try Gmail without 2FA — app passwords require it. If Google's app-passwords page says the setting is not available, 2-Step Verification is usually off.
- Don't save a note to this skill about a failure whose cause you haven't found. Notes are for fixes that worked.
- Don't volunteer system-risk warnings to the operator (no "the runtime may fail", "manual file edits required", etc.). If a step is risky, do it carefully — don't make them share the worry.
