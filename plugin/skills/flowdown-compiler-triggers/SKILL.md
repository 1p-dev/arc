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

## Programmatic webhook registration — exact recipes

When you've decided "use webhooks because…", **registering the
webhook with the external service is part of the compile**, not
something the operator does later out-of-band. The 2026-05-17
zendesk-draft-replies failure was exactly this: trigger rows
registered in our DB, manifest declared `webhook.fired`, but
nobody told Zendesk where to POST. The webhook URL existed in our
config; Zendesk had never heard of it; the email arrived at Zendesk
and went nowhere.

Two paths:

### Path A — programmatic (preferred)

The credential in `<workspace>/config/credentials/<service>.json`
usually has the scope to register a webhook directly. Make the call
from the compile worker (one shell exec is enough; no plugin tool
needed). Capture the registration's id in `compilation-notes.md` so
the operator and a future recompile can find / update / delete it.

Per-service recipes:

**Zendesk** — webhook is NOT enough on its own. Zendesk only POSTs to a
webhook when a **trigger** routes events to it. You must create BOTH:

1. `POST /api/v2/webhooks` — the destination
2. `POST /api/v2/triggers` — one per event-kind we care about, with
   `actions.notification_webhook = <webhook id>`

The 2026-05-17 zendesk-draft-replies session (`47318df3-...`) shipped
with the webhook registered but no triggers; tickets arrived in Zendesk
and went nowhere. Don't repeat it — create the triggers as part of the
same compile step.

**Before creating, check what already exists** (re-runs of the same
compile are the common case — duplicates pollute the Zendesk admin):

```bash
CREDS=$(cat "$WORKSPACE_DIR/config/credentials/zendesk.json")
SUB=$(echo "$CREDS" | jq -r .subdomain)
EMAIL=$(echo "$CREDS" | jq -r .email)
TOKEN=$(echo "$CREDS" | jq -r .token)
AUTH="$EMAIL/token:$TOKEN"
PUBLIC_URL=$(curl -s http://127.0.0.1:35679/flow/runtime/capabilities | jq -r .webhookPublicUrl)
WEBHOOK_NAME="flowdown-<flow-name>"
ENDPOINT="$PUBLIC_URL/webhooks/<flow-name>"

# Idempotency: look for an existing webhook with this exact endpoint
EXISTING=$(curl -sS -u "$AUTH" "https://$SUB.zendesk.com/api/v2/webhooks" \
  | jq -r --arg e "$ENDPOINT" '.webhooks[] | select(.endpoint==$e) | .id' | head -1)

if [ -n "$EXISTING" ]; then
  WEBHOOK_ID="$EXISTING"
else
  WEBHOOK_ID=$(curl -sS -u "$AUTH" \
    -X POST -H "Content-Type: application/json" \
    -d "{\"webhook\":{\"name\":\"$WEBHOOK_NAME\",\"endpoint\":\"$ENDPOINT\",\"http_method\":\"POST\",\"request_format\":\"json\",\"status\":\"active\",\"subscriptions\":[\"conditional_ticket_events\"]}}" \
    "https://$SUB.zendesk.com/api/v2/webhooks" | jq -r .webhook.id)
fi
```

Then create ONE trigger per event-kind. The flow's manifest tells you
which events matter (e.g. `zendesk.ticket.created`, `zendesk.ticket.updated`):

```bash
# Ticket created — fires on tickets that are new
curl -sS -u "$AUTH" -X POST -H "Content-Type: application/json" \
  -d "{\"trigger\":{\"title\":\"$WEBHOOK_NAME — ticket created\",\"active\":true,\"conditions\":{\"all\":[{\"field\":\"update_type\",\"operator\":\"is\",\"value\":\"Create\"}]},\"actions\":[{\"field\":\"notification_webhook\",\"value\":[\"$WEBHOOK_ID\",\"{\\\"event\\\":\\\"ticket.created\\\",\\\"ticket\\\":{\\\"id\\\":\\\"{{ticket.id}}\\\"}}\"]}]}}" \
  "https://$SUB.zendesk.com/api/v2/triggers" | jq -r .trigger.id

# Ticket updated — fires on tickets that change
curl -sS -u "$AUTH" -X POST -H "Content-Type: application/json" \
  -d "{\"trigger\":{\"title\":\"$WEBHOOK_NAME — ticket updated\",\"active\":true,\"conditions\":{\"all\":[{\"field\":\"update_type\",\"operator\":\"is\",\"value\":\"Change\"}]},\"actions\":[{\"field\":\"notification_webhook\",\"value\":[\"$WEBHOOK_ID\",\"{\\\"event\\\":\\\"ticket.updated\\\",\\\"ticket\\\":{\\\"id\\\":\\\"{{ticket.id}}\\\"}}\"]}]}}" \
  "https://$SUB.zendesk.com/api/v2/triggers" | jq -r .trigger.id
```

Capture every id in `compilation-notes.md` under
`external-webhook-registration` (see schema below). Future recompiles
read those ids to update/delete cleanly instead of creating duplicates.

**Stripe** — `POST /v1/webhook_endpoints`:
```bash
TOKEN=$(jq -r .secret_key "$WORKSPACE_DIR/config/credentials/stripe.json")
PUBLIC_URL=$(curl -s http://127.0.0.1:35679/flow/runtime/capabilities | jq -r .webhookPublicUrl)
curl -sS -u "$TOKEN:" \
  -d "url=$PUBLIC_URL/webhooks/<flow-name>" \
  -d "enabled_events[]=charge.succeeded" \
  -d "enabled_events[]=charge.failed" \
  https://api.stripe.com/v1/webhook_endpoints
# Returns {"id":"we_...","secret":"whsec_..."} -- save the secret to
# the credentials file (used by webhook-triggered.mjs for HMAC verify).
```

**GitHub** — `POST /repos/:owner/:repo/hooks`:
```bash
TOKEN=$(jq -r .token "$WORKSPACE_DIR/config/credentials/github.json")
OWNER=...; REPO=...
PUBLIC_URL=$(curl -s http://127.0.0.1:35679/flow/runtime/capabilities | jq -r .webhookPublicUrl)
curl -sS -u "$TOKEN:" \
  -H "Accept: application/vnd.github+json" \
  -X POST \
  -d "{\"name\":\"web\",\"config\":{\"url\":\"$PUBLIC_URL/webhooks/<flow-name>\",\"content_type\":\"json\",\"secret\":\"<random>\"},\"events\":[\"push\",\"pull_request\"],\"active\":true}" \
  "https://api.github.com/repos/$OWNER/$REPO/hooks"
```

**Generic** — read the service's API docs (use WebSearch / context7
MCP). The pattern is always: POST to a webhook-registration endpoint
with the URL we want them to POST to + the events we care about.
Capture whatever id/secret comes back; write to compilation-notes.md.

### Path B — manual fallback (only when programmatic fails)

If the service has no API for webhook registration, OR the credential
doesn't have the scope, OR the operator explicitly asks for manual:
ask in the build chat in plain English. Give them everything they
need to paste into the service's admin UI:

> *Zendesk needs to know where to send webhook events. Go to Zendesk
> Admin Center → Apps and integrations → Webhooks → Create webhook.
> URL: `https://your-public-url/webhooks/zendesk-draft-replies` ·
> Method: POST · Request format: JSON · Active: yes. Then create a
> Trigger that fires on ticket events and notifies this webhook.*

The compile is NOT done until either Path A registration succeeded
(with the id recorded) OR Path B instructions were given AND the
operator confirmed "yes I set it up". A build that registers
`webhook.fired` triggers in our DB without one of these is dead on
arrival — that's the failure mode 2026-05-17 hit.

## What MUST be in compilation-notes.md after a webhook compile

```yaml
external-webhook-registration:
  service: zendesk
  path: A    # A = programmatic, B = manual, N = N/A (polling)
  registered-id: "01HXY..."          # the webhook id; required for path A
  endpoint-url: "https://.../webhooks/<flow-name>"
  events: ["zendesk.ticket.created", "zendesk.ticket.updated"]
  trigger-ids:                        # services that need triggers/rules to
    - id: "36135928402077"            # route events to the webhook (e.g.
      event: "zendesk.ticket.created" # Zendesk) MUST list every trigger id.
    - id: "36135899326493"            # If the service routes natively
      event: "zendesk.ticket.updated" # (e.g. Stripe enabled_events), omit.
  registered-at: "2026-05-17T01:23:45Z"
  signing-secret-env: "ZENDESK_WEBHOOK_SECRET"   # if HMAC used
  notes: "Created webhook + 2 triggers in Zendesk admin via API. To
          delete: DELETE /api/v2/webhooks/<id> and each trigger id."
```

For path B, replace `registered-id` with `operator-confirmed-at:
<timestamp>` and `notes: "Operator confirmed manual setup in Zendesk
admin on <date> at the URL above"`.

**Acceptance check** (the coordinator's Acceptance Review uses this):
- `service` and `path` present
- If `path: A` — `registered-id` non-empty; for services that need routing
  triggers (Zendesk-class), `trigger-ids` has one entry per declared event.
- If `path: B` — `operator-confirmed-at` non-empty.
- If `path: N` — `notes` explains WHY polling (no webhook support, or
  operator-chosen for rate-limit reasons, etc.).

The coordinator's Section 0 webhook decision MUST cite this block
verbatim. The Acceptance Review confirms the block exists with
either a registered id or an operator-confirmed line — if neither,
the build doesn't land.
