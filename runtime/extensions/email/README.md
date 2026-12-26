# email

Email as a first-class channel of the Player One gateway: IMAP IDLE inbound with polling fallback, SMTP outbound, a non-LLM filter pipeline, bounces surfaced to the operator inbox. A bundled extension, compiled by the gateway build into `dist/extensions/email` and loaded with origin `bundled` on every deployment.

Channel architecture overview: `docs/technical/subsystems/channels.md`.

## Layout

- `index.ts` exports the `defineChannelPluginEntry` default plus the schema, types, runtime and host-binding seam.
- `src/channel.ts` is `emailChannelPlugin satisfies ChannelPlugin`; `src/host-wiring.ts` is `EmailChannelRuntime` (monitor, pipeline, alerts, outbound).
- `test/` holds the suites; run them with `pnpm test -- extensions/email` from `runtime/`.
- `docs/INTEGRATION.md` is the Greenmail recipe for live IMAP/SMTP checks.

## Runtime dependencies

`imapflow`, `mailparser` and `nodemailer` are never bundled (`tsdown.config.ts`, `deps.neverBundle`): the image and the bare-metal build both resolve them at runtime from `dist/extensions/email/node_modules`, staged by `runtime-postbuild` because the package sets `player-one.bundle.stageRuntimeDependencies`. Versions are pinned exactly so every deployment runs the same transports.

## Duplicate mail

The Message-IDs of the last 10,000 delivered mails of an account are kept in `handled-mail-<account>.json` in the channel's state folder, so a mail that comes again after a gateway restart is dropped, whether or not the IMAP cursor was saved. A mail whose dispatch failed is not in the file and is tried again (`src/inbound/handled-mail-store.ts`).

## Startup and enablement

The manifest sets `player-one.startup.registerChannelBeforeConfigured`, so the gateway registers the channel at boot whenever the plugin is enabled, before any account exists; that keeps Email on the Communications page and lets `channels.email` hot-reload when the first account is written. The container reconcile completes `plugins.allow` with `email` and seeds `plugins.entries.email.enabled` when the image ships the extension. A tenant switches the channel off with `plugins.entries.email.enabled: false` or `plugins.deny`.

## Credentials

Every `pass` slot accepts a vault `secretRef` or the Player One `SecretRef` contract (`env` | `file` | `exec`).

An account with `auth: { mode: "oauth2", provider: "microsoft-365", connectionRef }` has no `pass` slots: it signs in to IMAP and SMTP with XOAUTH2, drawing access tokens from the gateway's Microsoft 365 connection (`runtime/src/connections/microsoft-365.ts`) through `runtime.connections.mailboxAccessToken`. The gateway keeps the refresh token in the Vault, refreshes before expiry and writes rotated refresh tokens back; the extension fetches a token per IMAP connect (`src/inbound/imap-monitor.ts`) and per SMTP session through nodemailer's provision callback (`src/outbound/smtp-adapter.ts`). A refused refresh classifies as an authentication failure and parks the account with the reconnect cause; an unreachable token endpoint retries on the ladder.

An account with `auth: { mode: "oauth2", provider: "google-workspace", connectionRef }` sends through the Gmail HTTPS API (`src/outbound/gmail-api-adapter.ts`, `users.messages.send`) instead of SMTP, so `outbound.smtp` is optional and outbound works even where SMTP ports are blocked. It requests tokens through `runtime.connections.mailboxAccessToken({ connectionRef, purpose: "send" })`, which accepts any send-capable Gmail scope (`gmail.send`, `gmail.compose`, `gmail.modify`, or `https://mail.google.com/`), while IMAP inbound still requires `https://mail.google.com/` under the default `"mailbox"` purpose.

## Sender trust

No inbound email ever carries owner authority, regardless of DMARC or allowlists (D-1211): every inbound email turn is outside (`CommandAuthorized: false`, `SenderIsExternalUser: true`, no owner-only or elevated tools) and never settles an operator question, exec approval, UI card, `/approve`, or operator-addressed flow ask. `filters.allowFrom` controls only which senders are admitted to the mailbox and never grants owner authority.

Because a From line is only what the sender typed, `src/security/sender-trust.ts` still checks the receiving server's DMARC verdict to isolate spoofed mail claiming an allowlisted address and to signal flows: only `pass`, and under `filters.trustRequiresDmarc` "not-fail" (the default) also `none` (no DMARC record), confirms the From; `fail`, `quarantine`, `reject`, `permerror`, `temperror` or anything else leaves it unconfirmed. The verdict comes from the receiving server's own `Authentication-Results` only (`src/inbound/auth-results.ts`): the topmost header and the ones straight after it from the same server (the same authserv-id, one under the other, or siblings under one parent, as iCloud and OpenDKIM/OpenDMARC milters write them), a repeated method taking its worst result (DKIM its best). Each entry is read only for the `method=result` it starts with, after quoted strings and comments are dropped in one quote-aware pass; a quote or comment opened mid-token, a stray `)`, or one left open marks the block unreadable, and an unreadable block is never verified. `arc` is read from the topmost header only. A forwarded mail whose DMARC broke on the way still counts when the receiving server sealed it itself (the newest ARC set is its own, as Gmail's is on every message), its `arc=pass` stands, and the set just below its own was sealed by a domain in `filters.trustedArcSealers` (absent means `google.com` and `microsoft.com`) that recorded DMARC pass at its hop. Microsoft 365 writes no authserv-id and no `arc=` result, so its mailboxes cannot use this path. A From naming more than one address is never verified. A mail that misses the check is still delivered to the agent and to flows, in a separate conversation (`unverified:<address>`), never the allowlisted correspondent's normal thread: replies from it are addressed to that conversation, so they are threaded and recorded there. The dispatch sets `SenderIdentityUnverified: true` (flows see `senderIdentityUnverified: true` on the `channel.message` event and non-operator contact asks are not settled by an unverified From), adds a `Sender trust: unverified (<reason>)` line after the `Auth:` line, which stays byte-identical, and logs one `sender trust downgraded` line naming the sender's domain only. With `filters.authServId` set, the topmost header must carry that authserv-id or one under it; never set one for a Microsoft 365 mailbox. A receiving server that writes no `Authentication-Results` of its own leaves the sender's on top, so verification is not really available there; a webhook account without an authserv-id shows a notice on its channel status.
