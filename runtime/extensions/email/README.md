# email

Email as a first-class channel of the Player One gateway: IMAP IDLE inbound with polling fallback, SMTP outbound, a non-LLM filter pipeline, bounces surfaced to the operator inbox. A bundled extension, compiled by the gateway build into `dist/extensions/email` and loaded with origin `bundled` on every deployment.

Canonical spec: [private-repo/1p/plans/email-channel/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/email-channel/PLAN.md). Architecture decisions: `engram/concepts/decisions/email-channel-plugin.md`.

## Layout

- `index.ts` exports the `defineChannelPluginEntry` default plus the schema, types, runtime and host-binding seam.
- `src/channel.ts` is `emailChannelPlugin satisfies ChannelPlugin`; `src/host-wiring.ts` is `EmailChannelRuntime` (monitor, pipeline, alerts, outbound).
- `test/` holds the suites; run them with `pnpm test -- extensions/email` from `runtime/`.
- `docs/INTEGRATION.md` is the Greenmail recipe for live IMAP/SMTP checks.

## Runtime dependencies

`imapflow`, `mailparser` and `nodemailer` are never bundled (`tsdown.config.ts`, `deps.neverBundle`): the image and the bare-metal build both resolve them at runtime from `dist/extensions/email/node_modules`, staged by `runtime-postbuild` because the package sets `player-one.bundle.stageRuntimeDependencies`. Versions are pinned exactly so every deployment runs the same transports.

## Startup and enablement

The manifest sets `player-one.startup.registerChannelBeforeConfigured`, so the gateway registers the channel at boot whenever the plugin is enabled, before any account exists; that keeps Email on the Communications page and lets `channels.email` hot-reload when the first account is written. The container reconcile completes `plugins.allow` with `email` and seeds `plugins.entries.email.enabled` when the image ships the extension. A tenant switches the channel off with `plugins.entries.email.enabled: false` or `plugins.deny`.

## Credentials

Every `pass` slot accepts a vault `secretRef` or the Player One `SecretRef` contract (`env` | `file` | `exec`).

An account with `auth: { mode: "oauth2", provider: "microsoft-365", connectionRef }` has no `pass` slots: it signs in to IMAP and SMTP with XOAUTH2, drawing access tokens from the gateway's Microsoft 365 connection (`runtime/src/connections/microsoft-365.ts`) through `runtime.connections.mailboxAccessToken`. The gateway keeps the refresh token in the Vault, refreshes before expiry and writes rotated refresh tokens back; the extension fetches a token per IMAP connect (`src/inbound/imap-monitor.ts`) and per SMTP session through nodemailer's provision callback (`src/outbound/smtp-adapter.ts`). A refused refresh classifies as an authentication failure and parks the account with the reconnect cause; an unreachable token endpoint retries on the ladder.

## Sender trust

An exact address in `filters.allowFrom` is also how the gateway knows the owner by email, and a From line is only what the sender typed. So `src/security/sender-trust.ts` checks the receiving server's DMARC verdict: only `pass`, and under `filters.trustRequiresDmarc` "not-fail" (the default) also `none` (no DMARC record), confirms the From; `fail`, `quarantine`, `reject`, `permerror`, `temperror` or anything else leaves it unconfirmed. The verdict comes from the receiving server's own `Authentication-Results` only (`src/inbound/auth-results.ts`): the topmost header and the ones straight after it from the same server (the same authserv-id, one under the other, or siblings under one parent, as iCloud and OpenDKIM/OpenDMARC milters write them), a repeated method taking its worst result (DKIM its best). Each entry is read only for the `method=result` it starts with, after quoted strings and comments are dropped in one quote-aware pass; a quote or comment opened mid-token, a stray `)`, or one left open marks the block unreadable, and an unreadable block is never verified. `arc` is read from the topmost header only. A forwarded mail whose DMARC broke on the way still counts when the receiving server sealed it itself (the newest ARC set is its own, as Gmail's is on every message), its `arc=pass` stands, and the set just below its own was sealed by a domain in `filters.trustedArcSealers` (absent means `google.com` and `microsoft.com`) that recorded DMARC pass at its hop. Microsoft 365 writes no authserv-id and no `arc=` result, so its mailboxes cannot use this path: the owner's mail forwarded through a list or a Google Group into Microsoft 365 is downgraded. A From naming more than one address is never verified. A mail that misses the check is still delivered to the agent and to flows, on the agent the owner's binding names but in a conversation of its own (peer `unverified:<address>`), never the owner's: replies from it are addressed to that conversation, so they are threaded and recorded there, never in the owner's thread. The dispatch sets `SenderIdentityUnverified`, which the gateway reads as "no owner authority, no inherited session authority, no elevated tools, no steering a run in flight, no answering the operator's questions or approvals, no answering a flow's ask"; flows see `senderIdentityUnverified: true` on the `channel.message` event. It adds a `Sender trust: unverified (<reason>)` line after the `Auth:` line, which stays byte-identical, and logs one `sender trust downgraded` line naming the sender's domain only. Nothing is written to the operator's chat: the agent that receives the mail, or the flow, decides what to do with it. With `filters.authServId` set, the topmost header must carry that authserv-id or one under it; never set one for a Microsoft 365 mailbox. A receiving server that writes no `Authentication-Results` of its own leaves the sender's on top, so verification is not really available there; nothing changes for that case. A webhook account without an authserv-id keeps the old behaviour and shows a notice on its channel status.
