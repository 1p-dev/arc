# A flow may do its own routing: `inbound.routing` splits the v5 rule

Date: 2026-09-14
Lane: `lane/flow-deterministic-inbound`
Ruling: operator, 2026-09-14 -- "why cant a flow just do the routing - i say we allow it"

## What changed

The build acceptance gate `validatePrimitiveUsage` (`runtime/src/flowdown/runtime/build-security.ts`) used to require BOTH `normaliseInbound` and `AgentConversation` in `artifact.mjs` for any flow with a `channel.message` trigger, with no exemption. It now requires `normaliseInbound` unconditionally and the `AgentConversation` router only when the trigger row routes as `"conversation"`.

A `channel.message` trigger row gained `inbound.routing`, a sibling of `handling` and `filter`:

- `"conversation"` -- the default, and what every row written before this field means. The flow reads what a person wrote and answers it, so acceptance requires the router and refuses if/else or regex over the text.
- `"deterministic"` -- the flow decides on the normalised fields alone. Acceptance asks for no router.

The vocabulary has one owner, `runtime/src/flowdown/store/inbound-routing.ts`. `assertCompiledTriggerRowsAcceptable` refuses a value that is neither, by name, at acceptance; everywhere else an unrecognised value reads as `conversation`, so the gate fails towards asking for the router rather than away from it. There is no schema version: a missing field reads `conversation`, so no accepted build changes meaning. A row that GAINS `inbound` re-hashes to a new subscription id and re-stages disabled, exactly as `handling` does.

## Why

Commit 927496df0 (2026-05-22) and the flowdown v5 plan banned hand-rolled payload parsing and regex routing because compiled flows kept breaking on real human messages. That defect is real and the reading half of the rule still prevents it: envelope shapes differ per channel and move under a flow that parses them itself.

The router half assumed there was always a human sentence to route. On 2026-09-14 the gate refused a witness flow on dev-host whose whole point was to own an inbound message deterministically -- record four fields, reply to nothing -- a shape the `handling: handle` contract from lane `inbound-flow-claim` had just made first class. A flow that answers nobody has nothing for a router to read, and the mandate refused it anyway.

The line to teach: a flow that answers a human needs the router. A flow that records, forwards, files, filters on normalised fields or claims a message for a machine does not. "It depends on what the message says" means it answers the human, and the default stands.

## Where it is taught

`flowdown-compiler-triggers` holds the authoritative passage (beside `handling`). `flowdown-compiler-artifact`, `flowdown-compiler-node` and its email channel reference, `flowdown-lint` (C5: a flow that files without interpreting is executable as written), `flowdown-compile` (ask it with the ownership question and record the answer in `REVIEW.md`), `trigger-debugging` (read at acceptance, never at dispatch, so it explains a refused build and never a missing run), and `flowdown/runtime/js/lib/CATALOGUE.md`.

The `inbound-owned` reference flow is now the deterministic worked example: it claims a receipts address, files each mail from the normalised fields and the transport's own arrival time, and speaks to nobody. `approval-request` and `message-triage` remain the conversational examples.

## Ownership and routing are two questions

They are asked together and confused easily. `handling` decides who ELSE gets the message (`observe` leaves the agent its turn, `handle` claims it). `inbound.routing` decides whether the FLOW needs a model to route it. Either can be taken without the other.
