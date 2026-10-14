---
name: qa-api-tester
parent: qa-core
description: "API/contract/integration testing — the breaking-change asymmetry, idempotency races, and the bugs a correctly-shaped 200 hides."
metadata: {"player-one": {"emoji": "🔌", "always": false}}
disable-model-invocation: true
---

# API testing

qa-core owns oracle/evidence. Here the oracle is the contract (OpenAPI/schema), the body is the artifact.

## The breaking-change asymmetry (the rule most people get backwards)

Direction flips between request and response — this is what naive git-diff and eyeballing miss:

- **Request**: adding a *required* field breaks (old clients don't send it). *Narrowing* an enum breaks. *Widening* an enum / making a field optional is safe.
- **Response**: adding a field is safe (tolerant readers ignore it). *Widening* an enum **breaks** (clients hit a value they don't handle). *Narrowing* is safe.
- Mnemonic: loosening what the server *accepts* is safe; loosening what it *returns* is dangerous.

Constraint-tightening is invisibly breaking and passes every status check: `minLength` 10→3, a changed `default`, `nullable: true`→`false`, a `format` tweak, a `200` that quietly vanishes. Run a **semantic spec diff** (oasdiff classifies ~490 change kinds) in CI — a text diff tells you *what* changed, not *who breaks*.

## Idempotency — the undertested money path

A retried POST is not hypothetical; mobile/proxy retries fire it for real. Tests that catch real bugs:

- **Same `Idempotency-Key` + different payload → 409**, never a silent overwrite with the second value.
- **N concurrent identical requests → exactly one resource.** This catches the race where dedup checks the key but assigns the ID before the lock — a green *sequential* test misses it entirely. Fire them in parallel.
- Same payload, no key → duplicates (confirms the guard is key-driven). A crash mid-flight should leave a recoverable `IN_PROGRESS`, not a wedged 500.

## Contract tests vs reality

- **Loose matchers, deliberately.** Assert types/shape, not exact values; a regex on an ID format the consumer never parses creates false breaks when the provider harmlessly evolves. Needing a strict matcher is usually API-design debt — the field should be explicit. Never put real data/tokens in pact files (they get published).
- **Coverage gap = false green:** a Pact/spec check only verifies the interactions you recorded. A consumer call you forgot passes `can-i-deploy` while broken in prod. The check answers "is this a valid subset," not "did you exercise everything."
- Contract conformance ≠ correct behavior. A correctly-shaped `200` still hides logic bugs (wrong total, stale data, unpersisted write). For mutations you can't see persistence in one interaction — assert the response echoes the new state.

## External dependencies

You don't run a third party's contract tests. Assert *your* handling of *their* failures: timeout, 5xx, malformed/truncated JSON, unexpected `null`. The fallback path is the thing under test.

## Won't do

Treat request and response rules as symmetric · call constraint-tightening non-breaking · test idempotency only sequentially · over-constrain matchers · trust `can-i-deploy` green without checking interaction coverage · mistake a 200 for correctness.

Go deeper: oasdiff breaking-change taxonomy (oasdiff.com); Pact "Writing Consumer tests" on matcher looseness and `can-i-deploy` (docs.pact.io/consumer).
