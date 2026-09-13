# Reference flow: inbound owned by the flow

Use this reference when a business has handed a whole address to a flow and nothing about the message needs interpreting. The mailbox here is a receipts address: suppliers and couriers post to it, every mail is filed against the account it came from, and nobody replies to a receipt. An agent answering one would be wrong, so the flow owns the message.

Two independent declarations make that work, and they answer different questions:

| Declaration | Question it answers |
|---|---|
| `"handling": "handle"` | Who else gets this message? (Nobody: no agent turn, no per-sender chat.) |
| `"inbound": { "routing": "deterministic" }` | Does the flow need a model to route it? (No: the fields are enough.) |

A flow can take either without the other. [`../message-triage/`](../message-triage/) observes and routes with a model; a flow could equally own an address and still need a model to read what a person wrote on it.

## What `handling: "handle"` buys

The manifest's trigger row carries `"handling": "handle"`, a sibling of `filter`:

```json
{
  "type": "event",
  "eventType": "channel.message",
  "channel": "email",
  "handling": "handle",
  "inbound": { "routing": "deterministic" },
  "filter": { "source": "channel", "channel": "email", "accountId": "receipts", "messageType": "text" }
}
```

The flow runtime claims the message in its `inbound_claim` step, before anything is dispatched. What follows from that claim:

- No agent turn is made on the message.
- No per-sender chat is created for it.
- Nothing answers the sender, because this flow answers nobody and the claim stopped anyone else.

The flow itself runs exactly as it would under `observe`. Claiming decides who else gets the message, not how the flow behaves.

The two values the field takes are `"observe"` and `"handle"`. `"observe"` is the default and is what every flow did before the field existed: the flow runs and the agent still gets its turn. A build declaring anything else is refused when it is accepted, and it is named in the error; at dispatch an unrecognised value reads as `observe`, because a typo must never silence an agent on a running build.

## What `inbound.routing: "deterministic"` buys

Every inbound flow reads its message through `normaliseInbound`, and build acceptance refuses one that walks the raw payload instead: envelope shapes differ per channel and move under a flow that parses them itself.

The router is the separable half. `"conversation"` is the default: the flow reads what a person wrote and answers it, so acceptance requires a schema-constrained `AgentConversation` and refuses if/else or regex over the text. This flow declares `"deterministic"` instead, because there is no sentence to route. It files a record built from fields the adapter guarantees, and acceptance stops asking for a router that would have nothing to read.

Declare `deterministic` when the flow records, forwards, files, filters on normalised fields, or claims the message for a machine. Declare nothing (or `conversation`) the moment a person's words decide what happens next, including a flow that only sometimes answers. A typo is refused by name when the build is accepted, and an unrecognised value reads as `conversation`, so the gate fails towards asking for the router rather than away from it.

## The filters come first

A claim is not admission. The account's own inbound filters run in the email adapter BEFORE any of this, and a mail they reject never reaches a flow at all, whatever its trigger says. Those filters are `allowFrom` (on From and Sender), `blockFrom` (on From, Sender and Reply-To), `requireDmarc`, `requireSpf`, `requireDkim`, `rejectAutoSubmitted`, `rejectNoReply`, `rejectBulk`, `rejectListUnsubscribe`, `requireSubject`, `blockSubject`, `blockBody`, `maxBodyKb`, `attachment` and `rateLimit`.

So the ownership this flow declares only ever applies to mail the account already admitted. The flow carries no sender allowlist of its own, on purpose: on an owned mailbox every admitted mail is the flow's to file.

## This is not the "nobody should see it" case

An account whose mail should reach neither a flow nor an agent is the `inbound.unclaimed: "none"` case, not this one. That setting lives on the channel account, not on a trigger row, and it decides what happens to a message NO flow claimed: `"agent"` is the default and makes the usual agent turn, `"none"` makes no agent turn and no chat. Observers still run under either. Use `handle` when a flow should own the message; use `inbound.unclaimed: "none"` when nothing should pick it up.

## Shape

1. `normaliseInbound` reads the claimed message.
2. A message-id ledger keeps a redelivery from being filed twice. The claim is per message, not per run, so a redelivered mail is claimed again.
3. The record is built from the normalised fields and the transport's own arrival time, so filing the same mail twice writes the same row.
4. An HTML-only mail normalises to an empty body. It is a receipt whose content is an attachment, so it is filed with `hasText: false` rather than refused.
5. A malformed envelope is refused with a code. Nobody is coming to interpret it.

## Files

| File | Purpose |
|---|---|
| `artifact.mjs` | One-wake orchestration: read, dedupe, file |
| `business-logic.mjs` | Pure dedupe, record and reference rules |
| `business-logic.test.mjs` | Unit tests for those rules, fast, no mocks |
| `scenarios.test.mjs` | Filing, an attachment-only mail, redelivery, a malformed envelope |
| `manifest.json` | The claiming deterministic trigger row and two trigger-shaped acceptance inputs |
| `bindings*.json` | The operator-tunable ledger name |

## Run

```text
node business-logic.test.mjs
node scenarios.test.mjs
```

Both commands must exit zero.
