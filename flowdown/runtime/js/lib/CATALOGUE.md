# Flow primitives catalogue

The shared plumbing every artifact composes instead of reinventing. Read
this index first; then read the source of the primitives you'll use (each
file's header + JSDoc is the full reference).

**Start from the closest reference flow under [`examples/`](examples/) and
copy its shape.** Each is complete + tested (artifact + business-logic +
scenarios + manifest + bindings). Pick by the flow's shape, not keywords:

| Reference flow | Shape — use when the flow… | Key primitives |
|---|---|---|
| `approval-request` | …reads a human message, classifies it, asks a human to approve, then acts (with an external API call + webhook-wait). The default starting point for human-facing flows. | normaliseInbound, AgentConversation (router), HumanConversation, useState, webhook register+await |
| `message-triage` | …reads one admitted channel message, classifies it, conditionally notifies, and finishes without an ask/resume cycle. The default for service notifications and inbox triage. | normaliseInbound, AgentConversation, HumanConversation.send, useState ledger |
| `inbound-owned` | …owns an address outright and files what arrives: the trigger row declares `"handling": "handle"`, so the flow claims the message and there is no agent turn and no per-sender chat behind it, and `"inbound": { "routing": "deterministic" }`, so acceptance does not ask for a model the flow has nothing to give. Pair with `message-triage`, which spells out the `"observe"` default and the conversational one. | normaliseInbound, useState ledger |
| `batch-report` | …runs on a cron/timer, processes N items with no human in the loop, sends a digest. (Also the **monitoring-a-feed** shape — poll + `useState` diff; see its README.) | Pipeline, AgentConversation, useState |
| `webhook-triggered` | …runs once per inbound HTTP POST to a stable URL (persistent webhook trigger). | normaliseWebhook, AgentConversation |
| `sub-flow-compose` (+ `-child`) | …calls another flow via `rt.askFlow` and acts on its typed result; the child is direct-callable. | AgentConversation, rt.askFlow, validateEntryPointInput (child) |
| `race-asks` | …fires a human ask AND an agent ask in parallel and proceeds with whichever answers first. | fireRaceAndSuspend, resolveRaceWinner, useState ledger |
| `cli-inspect` | …runs whitelisted local CLI tools and funnels their output to an LLM. Safety pattern: allowlist + execFile (no shell). | normaliseInbound, AgentConversation, child_process via execFile |

Read the chosen flow's `README.md` first — it maps each file to what it
teaches. The patterns below (routing, fanout rules, test mode) apply across
all of them.

Import through the package's stable bare specifiers:

```js
import { HumanConversation, AgentConversation } from "flowdown-runtime/conversation";
import { normaliseInbound, normaliseWebhook, matchToConversation } from "flowdown-runtime/inbound";
import { useState } from "flowdown-runtime/state";
import { Fanout } from "flowdown-runtime/fanout";
import { Pipeline } from "flowdown-runtime/pipeline";
import { fireRaceAndSuspend, resolveRaceWinner } from "flowdown-runtime/race";
```

`flow_build` vendors this package beside the accepted artifact. Compiler workers receive the resolved catalogue and examples paths from `flowdown_check_capabilities`; they do not scan the filesystem for them.

Run every advertised reference test with `node lib/test-examples.mjs` from the runtime package root.

## The primitives

| File | Export | Use for | Don't use when |
|---|---|---|---|
| `conversation.mjs` | `HumanConversation` | One human party, multi-turn (`ask` suspends + resumes, `send` is fire-and-forget). Owns smoke-key + target swap + history. | Pure batch with no human |
| `conversation.mjs` | `AgentConversation` | One LLM party — `ask(step, prompt, schema)` returns a parsed structured answer in-process (no suspend). The routing primitive: classify inbound, then dispatch. | You need a real human's reply (use HumanConversation) |
| `inbound.mjs` | `normaliseInbound(rt)` | Flatten a `channel.message` trigger/resume payload to `{ok, channel, accountId, senderId, contactId, text, subject, senderIdentityUnverified, raw}`. `senderId` remains the transport address; `contactId` is the separately resolved directory identity; `senderIdentityUnverified` is true when the channel could not confirm the sender (an email whose sender check failed), so the flow can skip or route that mail. The ONLY way to read inbound. | webhook trigger (use normaliseWebhook) |
| `inbound.mjs` | `normaliseWebhook(rt, {idPaths, idRegex, eventTypePath})` | Flatten a `webhook.fired` payload, extract an id by dotted path or regex. | channel.message (use normaliseInbound) |
| `inbound.mjs` | `matchToConversation(inbound, conversations)` | Find which open conversation an inbound belongs to, by sender (NOT by regex on text). | single-party flows |
| `state.mjs` | `useState(rt, namespace)` | Per-flow JSON state: `load`/`save`, `append` (timestamped history), `ledger(key)` → `has`/`get`/`mark` (idempotency). | run is one-shot, no state to persist |
| `fanout.mjs` | `Fanout` | N parties on (maybe different) channels, replies any order, advance on a declarative rule. Built on HumanConversation. | single party (use HumanConversation) |
| `fanout.mjs` | `evaluateRule(rule, ctx)` | Pure declarative rule eval (used internally; exported for tests). | — |
| `pipeline.mjs` | `Pipeline` | In-process batch: N items × M steps + summary. No human in loop. | batch must span invocations with a durable cursor (not yet supported) |

## The routing rule, made structural

The recurring compile bug is routing inbound by regex / payload shape.
The fix is built into the primitives, not a skill rule:

```js
// FIRST move on any inbound, whatever the flow does next:
const inbound = normaliseInbound(rt);                       // address bits only
const router = new AgentConversation(rt, { id: "router", agentId: "main" });
const route = await router.ask("route", `Given this message and state, what action is the user taking?\n\n${inbound.text}`, {
  type: "object",
  required: ["kind"],
  properties: { kind: { enum: ["start_campaign", "reply", "cancel", "question", "unclear"] } },
});
// dispatch on route.kind -- NEVER on inbound.text shape
```

`normaliseInbound` gives you who+where; `AgentConversation` gives you
*what they mean*. No `if (text.match(...))` anywhere.

The two halves answer to different rules, and the trigger row says which the
flow is. Reading through `normaliseInbound` is unconditional: build acceptance
refuses an inbound flow that walks the raw payload, because envelope shapes
differ per channel and move under a flow that parses them itself. The router is
required when the trigger row routes as `"conversation"`, which is the default
and covers every flow that reads what a person wrote and answers it.

A flow that records, forwards, files, filters on normalised fields or claims a
message for a machine has no sentence to route. It declares
`"inbound": { "routing": "deterministic" }` on the trigger row and dispatches on
the normalised fields; acceptance then does not ask for the router. Only the
words a person wrote are off limits to `if` and regex -- `inbound-owned` is the
worked example.

## Fanout rule kinds (declarative)

```js
{ kind: "all" }                     // everyone responded
{ kind: "any" }                     // ≥1 responded
{ kind: "quorum", n: 3 }            // ≥3 responded
{ kind: "quorum", fraction: 0.5 }   // ≥half (rounds up)
{ kind: "required", ids: ["alice"] }// these specific parties responded
{ kind: "and", rules: [...] }       // all sub-rules
{ kind: "or", rules: [...] }        // any sub-rule
```

## Test mode (every primitive)

When `FLOWDOWN_TEST_MODE=1`, primitives short-circuit external I/O into a
test buffer. The scenario runner uses the static `__test` hook:

```js
HumanConversation.__test.feed(conversationId, step, reply);  // script a reply
HumanConversation.__test.observe({ kind: "ask" });           // read what happened
HumanConversation.__test.pendingAsks();                       // asks awaiting reply
resetConversationTestState();                                  // between scenarios
```

Production and test paths share byte-identical primitive code; only the
I/O leaf swaps. See `private-repo/1p/plans/flowdown-v5/PLAN.md` §5 for the full testing
pattern (hook / recorder / replayer).
