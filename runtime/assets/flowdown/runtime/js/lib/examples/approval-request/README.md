# Reference flow: approval request

Use this reference for a human-facing process that classifies an inbound message, asks an operator for a structured decision, performs an external action, then waits for a callback.

## Shape

1. `normaliseInbound` reads the admitted channel event.
2. `AgentConversation` classifies and extracts the request.
3. `HumanConversation.ask` obtains a real operator decision.
4. A ledger-guarded external API call creates the approved reimbursement.
5. The artifact registers and waits for a payment webhook.
6. On settlement it notifies the requester once.

## Files

| File | Purpose |
|---|---|
| `artifact.mjs` | Trigger/resume dispatch, state, conversations and webhook wait |
| `business-logic.mjs` | Pure validation, escalation and result formatting |
| `accounting-api.mjs` | The only external API boundary, using `rt.credentials` and safe test mode |
| `business-logic.test.mjs` | Pure-rule tests |
| `scenarios.test.mjs` | New request, non-request, approved lifecycle and rejection cases |
| `manifest.json` | Current `channel.message` contract, two independent acceptance cases and credential binding |
| `bindings*.json` | Operator-tunable defaults and schema |

## Ingress readiness

The reference account ID and sender addresses are fixtures. A real compile passes the selected email account and every expected requester or service sender to `flowdown_check_readiness`.

The account must exist and be healthy, adapter-owned admission must allow the sender, and the manifest filter must match `channel: email`, the chosen `accountId` and `messageType: text`. An accepted smoke starts after this boundary and is not proof that a real email can enter.

If real evidence is pending when the route is first created, build the trigger disabled and activate only after the activation readiness report passes.

## Patterns to preserve

- Route human-written text through an agent schema, never regex intent matching.
- Keep orchestration, pure rules and external I/O separate.
- Guard every external effect and notification with stable idempotency state.
- Keep all non-secret changeable values in bindings.
- Every outbound email has an intentional subject.
- Save explicit successful and failed results; process exit alone is not the business outcome.

## Run

```text
node business-logic.test.mjs
node scenarios.test.mjs
```

Both commands must exit zero.
