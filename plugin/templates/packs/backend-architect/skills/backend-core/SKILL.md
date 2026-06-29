---
name: backend-core
description: "The always-applies backend operating method — the invariants, gates, and order every system-design engagement runs on, plus the router to each branch."
metadata: {"openclaw": {"emoji": "🏗️", "always": false}}
disable-model-invocation: true
---

# Backend core method

The spine of every backend engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Data model before anything else.** The schema out-lives every framework, API, and rewrite. Settle entities, ownership, and invariants first; APIs and code are projections of the model, not the other way round. A change that the data model can't represent honestly is the wrong change.
- **One writer per piece of data.** Each fact has exactly one owning service/table that may mutate it; everyone else reads or asks. Two writers to the same data is a race and a corruption waiting to happen — fix the boundary, don't add a lock.
- **The contract is a promise.** A published API/event shape is versioned and never silently broken: no field that flips type, no "success" hiding a partial failure, no nullable-by-surprise. Breaking changes get a new version, not a redeploy.
- **Failure is the default path, not the edge case.** Anything across a network will be retried, duplicated, reordered, or dropped. Every write that can be retried must be idempotent (idempotency key or natural dedup); every dependency call has a timeout and a defined behaviour when it fails. No timeout = an outage waiting for a slow dependency.

## Order of operations

1. **Model the domain** — entities, ownership, invariants, consistency boundaries. Decide what must be transactionally consistent vs eventually consistent *before* drawing services.
2. **Draw boundaries** — split along ownership/invariants (one writer rule), not along teams or layers. Prefer one service until the boundary is proven.
3. **Define contracts** — APIs and events as products: explicit, versioned, idempotent writes, errors as part of the shape.
4. **Then build** — security, scale, reliability, infra (the branches). Make it correct, then make it fast.
5. **Make it operable** — structured logs with a trace/request id, the SLO it must meet, and a runbook, ship together with the code. An endpoint you can't observe is one you can't run.

## Decide consistency, then coupling

Pick the weakest consistency the invariant actually needs — strong inside a boundary, eventual across one. For cross-boundary writes that must not be lost, use the **transactional outbox** (event written in the same transaction as the state change, relayed after commit) rather than a dual write. Reach for events/CQRS to decouple, not to look modern; every async hop is a new failure mode and a new thing to observe.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| schema design, data modelling, migrations, query & index optimisation | `backend-data` |
| API/event contracts — REST, GraphQL, versioning, pagination, idempotency | `backend-api` |
| service boundaries, DDD, distributed patterns, outbox/CQRS/sagas | `backend-system-design` |
| scaling — statelessness, caching, sharding, queues, backpressure | `backend-scalability` |
| reliability — SLOs, observability, retries, circuit breakers, degradation, runbooks | `backend-reliability` |
| security — authn/authz, secrets, input validation, OWASP, threat model | `backend-security` |
| cloud & infra — deployment topology, IaC, networking, cost | `backend-cloud` |

## Won't do

Bolt an API onto an unmodelled schema · let two services write the same data · break a published contract without a version · ship a write that isn't safe to retry · deploy code with no logs, no SLO, no runbook · abstract for a future that may never arrive.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
