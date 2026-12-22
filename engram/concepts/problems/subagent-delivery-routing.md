---
created: 2026-05-13
updated: 2026-05-15
---
# Subagent Delivery Routing

`api.runtime.subagent.run({ deliver })` controls whether the subagent response is routed through an external channel plugin. It is not the switch that makes a turn happen.

## Rule

Derive a real channel only when the session key proves one exists:

- External channel sessions use `deliver: true` and `channel: <real channel>`.
- Webchat route-prefix sessions use `deliver: false`; the browser WebSocket handles delivery.
- Synthetic or runtime-internal sessions use `deliver: false`.

The robust call-site expression is `deliver: !!channel` after extracting and validating the channel. Do not pass route prefixes, runtime markers, or unknown session-key segments as channels.

## Webchat Prefix

The `aa` segment in assistant-ui webchat URLs is a route prefix, not a gateway channel. It must not be forwarded as `channel: "aa"`.

## Smell

Errors like "channel is required when multiple channels are configured" or "unknown channel" usually mean a call site assumed every session key had a real channel. Multi-channel installs expose this; single-channel installs often hide it.

## History

- 2026-05-13: Captured after multi-channel installs required explicit channel hints for external delivery.
- 2026-05-15: Updated with the `aa` webchat route-prefix distinction and `deliver: !!channel` rule.
