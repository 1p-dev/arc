# email

Email as a first-class channel of the Easy gateway: IMAP IDLE inbound with polling fallback, SMTP outbound, a non-LLM filter pipeline, bounces surfaced to the operator inbox. A bundled extension, compiled by the gateway build into `dist/extensions/email` and loaded with origin `bundled` on every deployment.

Canonical spec: [planning/email-channel/SPEC.md](../../../planning/email-channel/SPEC.md). Architecture decisions: `engram/concepts/decisions/email-channel-plugin.md`.

## Layout

- `index.ts` exports the `defineChannelPluginEntry` default plus the schema, types, runtime and host-binding seam.
- `src/channel.ts` is `emailChannelPlugin satisfies ChannelPlugin`; `src/host-wiring.ts` is `EmailChannelRuntime` (monitor, pipeline, alerts, outbound).
- `test/` holds the suites; run them with `pnpm test -- extensions/email` from `easyclaw/`.
- `docs/INTEGRATION.md` is the Greenmail recipe for live IMAP/SMTP checks.

## Runtime dependencies

`imapflow`, `mailparser` and `nodemailer` are never bundled (`tsdown.config.ts`, `deps.neverBundle`): the image and the bare-metal build both resolve them at runtime from `dist/extensions/email/node_modules`, staged by `runtime-postbuild` because the package sets `openclaw.bundle.stageRuntimeDependencies`. Versions are pinned exactly so every deployment runs the same transports.

## Startup and enablement

The manifest sets `openclaw.startup.registerChannelBeforeConfigured`, so the gateway registers the channel at boot whenever the plugin is enabled, before any account exists; that keeps Email on the Communications page and lets `channels.email` hot-reload when the first account is written. The container reconcile completes `plugins.allow` with `email` and seeds `plugins.entries.email.enabled` when the image ships the extension. A tenant switches the channel off with `plugins.entries.email.enabled: false` or `plugins.deny`.

## Credentials

Every `pass` slot accepts a vault `secretRef` or the OpenClaw `SecretRef` contract (`env` | `file` | `exec`).
