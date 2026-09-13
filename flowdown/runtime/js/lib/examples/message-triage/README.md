# Reference flow: message triage

Use this reference for a channel message that is normalised, classified and conditionally delivered without a human ask or resume cycle. It is the common shape for service notifications, alerts and inbox triage.

## Shape

1. `normaliseInbound` reads the admitted message.
2. A narrow source selection rejects events outside this flow's intended sender set.
3. `AgentConversation` classifies the message as urgent, ordinary or irrelevant and returns a summary.
4. Relevant messages are delivered to the operator; irrelevant messages finish quietly.
5. A message-id/content ledger prevents duplicate delivery.

There is no `ask_human`, `awaitMatch` or resume branch. Do not start from the much heavier approval reference for this shape.

## This flow observes

The manifest's trigger row carries `"handling": "observe"`, a sibling of `filter`. It is the default, and it is what every flow did before the field existed, so it is spelled out here only to name the choice.

Observing means the flow runs on the inbound mail AND the agent still gets the same message, so a person writing to this address is answered in the per-sender chat as usual while the triage flow does its work alongside.

The alternative is `"handling": "handle"`, where the flow claims the message: no agent turn and no per-sender chat. See [`../inbound-owned/`](../inbound-owned/) for that shape. Those two are the only values the field takes, and a build declaring anything else is refused.

## Ingress boundary

`expectedSenders` and the manifest `from` filter select this flow's business source. They do not replace the channel adapter's security allowlist.

Before build and activation, pass the real channel, account and sender to `flowdown_check_readiness`. That tool checks live account health, adapter-owned admission and trigger compatibility. A scenario or acceptance fixture starts after admission and cannot prove a real sender is allowed.

## Files

| File | Purpose |
|---|---|
| `artifact.mjs` | One-wake orchestration, classification, delivery and idempotency |
| `business-logic.mjs` | Pure sender, classification, dedupe and formatting rules |
| `business-logic.test.mjs` | Exact sender, validation, dedupe and formatting tests |
| `scenarios.test.mjs` | Automated sender, unselected sender, irrelevant, urgent, ordinary and duplicate behaviour |
| `manifest.json` | Current channel trigger and a real trigger-shaped acceptance input |
| `bindings*.json` | Operator-tunable source, prompts, subjects and timeouts |

## Run

```text
node business-logic.test.mjs
node scenarios.test.mjs
```

Both commands must exit zero.
