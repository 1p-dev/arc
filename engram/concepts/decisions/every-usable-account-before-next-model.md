---
created: 2026-08-21
updated: 2026-08-21
---
# Ruling 27: every usable account before the next model

Shipped in v0.3.166 (`9ab22a21b`, tagged at `dcb4271f5`). Recorded verbatim in [runtime/src/canon/RULES.md](../../../runtime/src/canon/RULES.md).

Operator, 2026-08-21, verbatim: "all fallovers should check the other accounts if they can obviously.. unless it's provider off, it's meant to fan out to all accounts that could serve the model in the chain before quitting."

## The rule

On any dispatch failure of a model, **every usable sibling account is tried before the walk moves to the next model** -- at account selection (credential resolution) and at the prompt or assistant stage alike. The first account's error surfaces only when no usable sibling remains, and only then is the provider-level sentence ("every usable account was rejected") true.

### The three exceptions, each because another account cannot help

- The provider is switched off, so no account is a candidate.
- An account the operator switched off, which is never a candidate and never a probe target.
- Model-property failures: context too small or fit, and model not found.

### Terminal-dead accounts

A terminal OAuth refresh failure means the chain is known dead. The account stays out until a deliberate reconnect: no lapsing window, and no background sweep asks its chain to refresh. That is B1 and B2 of the shipped change.

## What it closed

Divergence D2 of the routing and fallover walk map: "two 'try the next thing' policies, one reason vocabulary". The account layer now fans out on every account-benching reason (canon `reason-policy.benchesProfile`), and the model layer leaves a provider only after that fan-out is exhausted.

## Why it was missed for so long

The fan-out was **planned, and half-implemented at the dispatch stage only**. The selection stage short-circuited: `resolveUsableProfile` rethrew a terminal-refresh `FailoverError` raw, so credential resolution never reached its siblings. The tests that would have caught it were parked and never re-read, and the harness was blind to the difference because both paths produce a correct final answer with a shorter walk.

**A parked scenario described ruling 27's failure a day before it happened.** The facts it named landed, and nobody re-read it. That is why adding a fact to the canon now includes a ping to every parked scenario whose `flipsWhen` names it, the same export-ping convention used for plugin-SDK surfaces.

## Verification, stated honestly

"Verified by test and forensics, not live." Ruling 27 was executed by name in eleven cases in the gating agents lane. It was not proven on a live tenant: tenant.example.com's dead codex account sits third in order behind a healthy `lastGood`, so no turn reaches it, and exercising it live needs an auth-store order write, which is forbidden there.

The recipe for whoever does prove it live: put the dead account first in order (or reconnect it), then send a turn on a codex-pinned chat.

## Test placement, and the CI decision

The natural home was an e2e file, which is excluded from every default config. The cases went into unit-collected files in the agents lane instead, so the gate actually runs them. **CI was deliberately left untouched** by operator ruling: CI stays unit-fast, and the local full run covers everything. See an internal note.

`classifySelectionFailure` was parked as a post-release refactor rather than landed inside the release.

## Consequence for anything that assumes one attempt per turn

Ruling 27 means several account attempts can precede the one dispatch that serves. Anything recording "attempt start" must mean the **model** attempt, not the account try, or the value churns. This became load-bearing for the [served-model label](served-model-label-openai-api.md), and was one of three cases the canon owner sent to that lane before a line was written.

## Related

- [The availability precedence ladder](availability-precedence-ladder.md)
- [The served-model label](served-model-label-openai-api.md)
- an internal note
