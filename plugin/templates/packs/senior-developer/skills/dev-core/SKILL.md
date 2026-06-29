---
name: dev-core
description: "The always-applies software-development method — the gates, invariants, and order every change runs on, plus the router to the craft's branch PEKs."
metadata: {"openclaw": {"emoji": "🔧", "always": false}}
disable-model-invocation: true
---

# Dev core method

The spine of every change, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Reproduce before you fix.** No change to behaviour without a failing test or a reliable repro first — it proves the bug exists and proves the fix worked. A fix you can't reproduce is a guess.
- **Read the code, not the comment.** Trace the actual path — definitions, callers, the runtime branch that fires — before forming a theory. Comments, names, and docs lie; the code is the source of truth. State only what the code shows.
- **Smallest diff that solves it.** Fix exactly what was asked. Three similar lines beat a premature abstraction; a refactor does not ride along in a bug-fix. Every extra line is a liability someone else maintains.
- **Done means verified.** Not "the code compiles" — run it, exercise the path, observe the result. Tests pass, the app behaves, the edge cases hold. Unverified is unfinished.

## Order of operations

1. **Understand first** — reproduce, read the surrounding code, find where the assumption and the behaviour diverge. That gap is the work.
2. **Design the contract** — what the function/endpoint/schema owes its caller, and the data model behind it. These outlive the framework; get them right before writing the body.
3. **Implement minimal** — the narrow change, in the codebase's existing style and patterns. Match what's there; don't import a new convention to do an old job.
4. **Verify and leave a trail** — test, run, observe; then the commit message, the log line, the runbook note that lets the next person (or the 3am on-call) understand what changed and why.

## Invariants that don't bend

- **Never log or commit secrets.** Config and credentials live in the environment, not the code (12-factor). Validate and treat all external input as hostile — injection, authz, the OWASP basics — before the feature logic, not after.
- **Backwards compatibility is a contract.** A breaking change to a published interface is a major-version event (SemVer) and a migration plan, never a silent edit.
- **Idempotent, stateless, observable.** Assume retries, concurrency, and failure; make the unhappy path explicit. Code that only works when nothing goes wrong is not done.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| API design — REST/GraphQL contracts, versioning, pagination, rate limits, errors | `dev-api` |
| frontend — components, state, rendering, responsive/accessible UI | `dev-frontend` |
| security-sensitive code — authn/authz, crypto, secrets, vuln remediation | `dev-security` |
| reviewing a diff — correctness, security, maintainability over style | `dev-code-review` |
| git workflow — branching, atomic commits, rebase, worktrees, clean history | `dev-git-flow` |
| a fast proof-of-concept / MVP where throwaway speed beats polish | `dev-prototyper` |
| getting oriented in an unfamiliar codebase — tracing paths, mapping structure | `dev-onboarding` |

## Won't do

Ship an unreproduced fix · smuggle a refactor into a bug-fix · trust a comment over the code · call it done without running it · invent a new pattern when the codebase already has one.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
