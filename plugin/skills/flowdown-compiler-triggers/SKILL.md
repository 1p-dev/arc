---
name: flowdown-compiler-triggers
description: External-service trigger decisions for Flowdown Node artifacts. Prefer webhooks over polling (cheaper, lower-latency, no drift). Six-step decision flow - check if service supports webhooks, check if credentials can register one programmatically, offer to auto-set-up in the build chat, fall back to manual setup or polling with documented reason. Load when the source flow connects to an external service like Zendesk, Stripe, GitHub, Slack, etc.
color: indigo
emoji: "🪝"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🪝"
---

# Flowdown Compiler — External-service triggers: prefer webhooks over polling

When the flow connects to an external service (Zendesk, Stripe,
GitHub, Slack, Calendly, anything with an API), **always check
whether webhooks are available BEFORE picking a polling-shaped
template like `batch-pipeline.mjs`**. Webhooks are cheaper, lower-
latency, and don't drift behind real-time state the way a cron-poll
does.

## Decision gate — write it down

Reading this skill is not enough. Before you start writing the
artifact for any flow that touches an external service, **say it
out loud in your thinking** in exactly this shape:

> "This flow uses **webhooks** because `<service>` supports them and
> `<credential>` can register them" — OR —
> "This flow uses **polling** because `<specific reason>` (no webhook
> support in the API / operator-chosen for rate-limit reasons / etc.)"

If you can't articulate the second form's specific reason, **you are
on the polling path by default and that's wrong** — go back to step
1 of the decision flow below and check whether webhooks are
actually unavailable, not just less-familiar.

The 2026-05-16 zendesk-draft-replies recompile (worker session
`6058f57f-...`) loaded this skill but never thought about the
webhook decision — the artifact shipped as hourly polling even
though Zendesk's REST API can register webhooks programmatically
using the same token already in workspace credentials. The skill
was read as reference rather than as a gate. The "say it out loud"
rule above is the fix.

## Decision flow

1. **Look up whether the service supports webhooks.** Most operators
   don't know. Use WebSearch / the context7 docs MCP if you don't
   already know the answer for the service. Examples that DO have
   webhooks the operator might not realise: Zendesk, Stripe, GitHub,
   GitLab, Slack, Calendly, Linear, Notion, Shopify, HubSpot, Twilio,
   Trello, Asana, Monday, Intercom, Front, Zapier-as-source.

2. **If webhooks are supported, check whether the credentials we
   already have can register one programmatically.** Most services
   expose a `/webhooks` or `/triggers` REST endpoint that the API
   token can hit. Zendesk has `/api/v2/webhooks` + `/api/v2/triggers`.
   Stripe has `/v1/webhook_endpoints`. GitHub has `/repos/:owner/:repo/hooks`.
   Test with a `dryRun: true` flag if the API supports it, or just
   read the API docs.

3. **If programmatic registration works**: surface it to the operator
   in the build chat: *"This flow can be webhook-driven instead of
   hourly polling. The Zendesk API token in your workspace credentials
   can register the webhook automatically — fire URL would be
   `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`. Want me to set it up?"*
   Operator says yes → compile against `webhook-triggered.mjs`, register
   the webhook as a one-time action during compile (or include the
   registration call in the artifact's first-run path). Document in
   `compilation-notes.md`.

4. **If programmatic registration isn't possible** (the API doesn't
   expose a webhook-registration endpoint, OR the credentials we have
   don't have the scope to call it): ask the operator to set it up
   manually. Give them the URL, signing-secret env var name (if
   `webhook-triggered.mjs` uses HMAC), and the events to subscribe to.
   Surface the URL via `flow.runtime.capabilities` if it includes a
   `webhookPublicUrl` field; otherwise `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`.

5. **Only fall back to polling** when (a) the service has no webhook
   support at all, OR (b) the operator explicitly chose polling for a
   reason (rate-limit avoidance on a low-frequency cron, etc.). When
   you do, document WHY in `compilation-notes.md`. Polling is a smell;
   make it visible.

6. **`OPENCLAW_PUBLIC_URL` capability gate**: any webhook path REQUIRES
   the gateway env var to be set. Query `flow.runtime.capabilities`
   BEFORE emitting a `webhook.fired` trigger subscription — if
   `webhooks.available === false`, fall back to polling OR refuse the
   compile and tell the operator to set the env var (see
   `OPERATIONS.md` → Public URL configuration).

The zendesk-draft-replies flow shipped on 2026-05-16 as hourly
polling. It should be webhook-driven — Zendesk's REST API can
register webhooks programmatically using the same `ZENDESK_API_TOKEN`
already in `<workspace>/config/credentials/zendesk.json`. A future
recompile that follows this decision flow would convert it.
