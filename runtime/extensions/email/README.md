# email

Email as a first-class channel of the Easy gateway: IMAP IDLE inbound with polling fallback, SMTP outbound, a non-LLM filter pipeline, bounces surfaced to the operator inbox. A bundled extension, compiled by the gateway build into `dist/extensions/email` and loaded with origin `bundled` on every deployment.

Canonical spec: [planning/email-channel/SPEC.md](../../../planning/email-channel/SPEC.md). Architecture decisions: `engram/concepts/decisions/email-channel-plugin.md`.

## Layout

- `index.ts` exports the `defineChannelPluginEntry` default plus the schema, types, runtime and host-binding seam.
- `src/channel.ts` is `emailChannelPlugin satisfies ChannelPlugin`; `src/host-wiring.ts` is `EmailChannelRuntime` (monitor, pipeline, alerts, outbound).
- `test/` holds the suites; run them with `pnpm test -- extensions/email` from `runtime/`.
- `docs/INTEGRATION.md` is the Greenmail recipe for live IMAP/SMTP checks.

## Runtime dependencies

`imapflow`, `mailparser` and `nodemailer` are never bundled (`tsdown.config.ts`, `deps.neverBundle`): the image and the bare-metal build both resolve them at runtime from `dist/extensions/email/node_modules`, staged by `runtime-postbuild` because the package sets `openclaw.bundle.stageRuntimeDependencies`. Versions are pinned exactly so every deployment runs the same transports.

## Startup and enablement

The manifest sets `openclaw.startup.registerChannelBeforeConfigured`, so the gateway registers the channel at boot whenever the plugin is enabled, before any account exists; that keeps Email on the Communications page and lets `channels.email` hot-reload when the first account is written. The container reconcile completes `plugins.allow` with `email` and seeds `plugins.entries.email.enabled` when the image ships the extension. A tenant switches the channel off with `plugins.entries.email.enabled: false` or `plugins.deny`.

## Credentials

Every `pass` slot accepts a vault `secretRef` or the OpenClaw `SecretRef` contract (`env` | `file` | `exec`).

An account with `auth: { mode: "oauth2", provider: "microsoft-365", connectionRef }` has no `pass` slots: it signs in to IMAP and SMTP with XOAUTH2, drawing access tokens from the gateway's Microsoft 365 connection (`runtime/src/connections/microsoft-365.ts`) through `runtime.connections.mailboxAccessToken`. The gateway keeps the refresh token in the Vault, refreshes before expiry and writes rotated refresh tokens back; the extension fetches a token per IMAP connect (`src/inbound/imap-monitor.ts`) and per SMTP session through nodemailer's provision callback (`src/outbound/smtp-adapter.ts`). A refused refresh classifies as an authentication failure and parks the account with the reconnect cause; an unreachable token endpoint retries on the ladder.

## Sender trust

An exact address in `filters.allowFrom` is also how the gateway knows the owner by email, and a From line is only what the sender typed. So `src/security/sender-trust.ts` checks the receiving server's DMARC verdict against `filters.trustRequiresDmarc` (absent means `not-fail`), accepting `arc=pass` in place of a failed DMARC for forwarded mail. It reads only the topmost `Authentication-Results` (`src/inbound/normalise.ts`), never a repeat below it, and comments inside it are ignored. A mail that misses it is still delivered to the agent and to flows; the dispatch sets `SenderIdentityUnverified`, which the gateway's `resolveCommandAuthorization` reads as "this From lends no owner authority and does not inherit the session's", adds a `Sender trust: unverified (<reason>)` line after the `Auth:` line, which stays byte-identical, and logs one `sender trust downgraded` line naming the sender's domain only. With `filters.authServId` set, the topmost header must carry that authserv-id. A webhook account without one keeps the old behaviour and shows a notice on its channel status, because a relay may add no header and the topmost one is then the sender's.
