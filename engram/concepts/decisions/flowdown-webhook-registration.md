---
created: 2026-05-15
updated: 2026-05-17
---
# Flowdown Webhook Registration

Webhook registration is part of compiling and accepting a flow, not a manual follow-up after delivery.

## Rules

- Prefer webhooks over polling for external services when the service can push events.
- The compiler must plan webhook registration up front, including the service-specific recipe and any operator-owned setup steps.
- Acceptance must include a webhook-registration block and, where practical, a real-fire smoke test.
- `OPENCLAW_PUBLIC_URL` is the capability gate for public callback URLs. If the gateway cannot derive a public URL, webhook compilation must block or produce an explicit operator action.
- One-shot per-run webhooks, persistent webhook triggers, and non-flow webhook consumers use the same receiver primitive, but the consumer contract differs by trigger type.
- Large incoming webhook bodies should go through tempfile handoff when spawning agents, rather than assuming the body cap is high enough.

## Operational Gotchas

- `flow.build` needs an explicit `workspaceId`; relying on name-like workspace identifiers breaks in clean paths.
- Body limits are lower in practice than the nominal JSON cap.
- Webhook UI and runtime registration must agree on which callbacks are public, persistent, and tied to a flow trigger.

## History

- 2026-05-15: Webhook receiver shipped end to end with public URL gating, one-shot and persistent trigger paths, generic non-flow consumers, `rt.ask_agent` dispatch repair, and a compiled real-world demo.
- 2026-05-16: Added `/manage/webhooks`, tempfile input handoff, and compiler guidance to prefer webhooks over polling.
- 2026-05-17: Made webhook registration a mandatory compile-stage responsibility with service recipes and acceptance checks.
