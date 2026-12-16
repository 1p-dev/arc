# Reference flow: webhook-triggered

The canonical v5 example for the **persistent webhook-triggered** shape.
**Copy this when a FLOW.md `## Trigger` says "run when an HTTP POST arrives
at this URL".** Every POST starts a new run.

Read [`../approval-request/`](../approval-request/) first: it is the
gold-standard reference for file layout, separation of concerns, config,
logging, and tests. This flow copies all of that and differs in exactly
one place: the trigger.

## One-shot webhook vs persistent webhook

These are different patterns and it matters which one a flow needs.

| | approval-request (one-shot) | webhook-triggered (persistent) |
|---|---|---|
| Who registers the URL | the artifact, mid-run, via `rt.webhook.register` | the operator, once, via FLOW.md `## Trigger` |
| Lifetime | one POST, then the URL dies | every POST, forever |
| What a POST does | resumes a suspended run | starts a brand new run |
| `rt.reason` on the POST | `"resume"` (`webhook.fired`) | `"trigger"` |
| In the manifest | nothing (registered at runtime) | a `triggerSubscriptions` entry |

This flow is the persistent shape. There is no `rt.webhook.register`, no
suspend, and no resume in its lifecycle. Each delivery is a fresh
`rt.reason === "trigger"` run that reads the body, decides what to do, and
ends.

## What it does

An external form provider POSTs an event every time someone interacts with
a form (`form.submitted`, `form.viewed`, etc.). The artifact reads the
delivery with `normaliseWebhook`, validates and shapes it into a domain
object, decides whether it is actionable, and for actionable events asks an
LLM to grade the priority and notifies the operator. Known-but-inert and
unknown event types are recorded and acknowledged but trigger no work.
Provider retries of the same event id are deduped via a state ledger.

## The files (and what each one teaches)

| File | Teaches |
|---|---|
| `artifact.mjs` | Orchestration only: the trigger handler, `normaliseWebhook`, the actionable / ignore branch, idempotency, and wiring the primitives to the rules. Thin. |
| `business-logic.mjs` | **Pure** domain rules (find the webhook envelope, shape + validate the event, classify the event type, format the notice). No `rt`, no IO. Trivially testable. |
| `business-logic.test.mjs` | Unit tests for the pure rules, fast, no mocks. |
| `scenarios.test.mjs` | The behavioural contract `flow_build` runs as a gate. Each scenario is one POST (or two, for the retry case). |
| `manifest.json` | The build manifest. Its `triggerSubscriptions` carries the **persistent** `webhook.fired` trigger. |
| `bindings.json` / `.smoke.json` / `.schema.json` | Operator-tunable config (production / smoke / typed schema). |

## Expressing the persistent trigger in the manifest

The operator's `## Trigger` becomes a `triggerSubscriptions` entry the
compiler emits. The runtime's HTTP ingress at `/webhooks/{name}` looks it
up and starts a new run per delivery:

```json
"triggerSubscriptions": [
  {
    "type": "event",
    "eventType": "webhook.fired",
    "name": "form-events",
    "filter": { "name": "form-events" },
    "maxBytes": 1000000
  }
]
```

`name` (and `filter.name`) is the path segment after `/webhooks/`. For a
provider that signs deliveries with simple HMAC, add a native
`signingSecretRef`, `signingHeader`, and `signingAlgorithm`. Grant the
`flow-webhook:<workspaceId>:<flowName>:<name>` integration `use`; the runtime
verifies without exposing the value. Legacy `signingSecretEnv` requires
`heal-vault-migration`.

## What the artifact sees on each delivery

The ingress publishes a webhook envelope as the trigger input:

```js
rt.input.payload.webhook = {
  name, headers, bodyRaw, bodyParsed, sourceIp, receivedAt,
}
```

`bodyParsed` is the parsed event JSON (when the content type was
`application/json`). The artifact pulls the envelope out, then hands the
event body to `normaliseWebhook` to extract a stable id and the event type.

## The patterns to copy

1. **`normaliseWebhook` is the only way to read the body.** Pull the
   envelope, then normalise the parsed event with `idPaths` +
   `eventTypePath`. No regex-on-string id digging in the artifact.
2. **Separation.** Orchestration and pure rules are two files; the
   artifact stays a thin trigger handler.
3. **Idempotency.** A provider that retries a delivery re-fires the flow
   with the same event id. A `useState` ledger makes the retry a no-op so
   the operator is never double-notified.
4. **Branch on meaning, not shape.** Only actionable event types do work;
   inert and unknown types are recorded and acknowledged so the provider
   stops retrying, but trigger no notification.
5. **Config-driven.** The webhook name, id paths, event-type path, notice
   template, and reasoning agent id are all in `defaultConfig` /
   `bindings.json`. No hardcoded business values.
6. **Dense logging.** Every wake, branch, decision, and side effect logs
   with structured data.
7. **No suspend.** The persistent shape never registers a per-run webhook
   and never awaits. `rt.reason !== "trigger"` is a misconfiguration and
   fails fast.

## Running the tests

The artifact imports `flowdown-runtime` as a bare specifier. A test
junction at `examples/node_modules/flowdown-runtime` is already set up, so
bare specifiers resolve when running node from inside this directory:

```
node business-logic.test.mjs
node scenarios.test.mjs
```

Both must exit 0.
