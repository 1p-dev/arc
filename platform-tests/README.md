# platform-tests

The platform's own test package: the unit battery, the live smoke harness, and the fixtures and helpers both rely on.

## What is here

- `unit/` -- the battery. Pure in-process tests against a temp filesystem or a temp SQLite database: no runtime, no network, no model. This is the `tests-unit` lane of `scripts/test-all.sh` and the only layer here that belongs in a battery.
- `smoke/` -- deterministic tests that drive tool endpoints and database state through a **running runtime**, with no model in the loop. They need a runtime to point at.
- `helpers/` -- scaffolding shared across the tree (prompt helpers, device auth, workspace setup). `evals/` imports these too.
- `fixtures/` -- flow and connection fixture data read by the suites.
- `player-one-test/` -- the test harness package (WebSocket RPC client, agent trace collection). It is a real built package, declared as a `file:` dependency of this one and imported as `player-one-test`; the probes under `scripts/probes/` and the suites under `evals/` consume it too.
- `setup.ts`, `vitest.config.ts` -- the shared runner configuration, including the alias table that lets a suite import runtime source through `player-one/plugin-sdk/*`.

## Running them

```
npm --prefix platform-tests install     # once
npm --prefix platform-tests run test:unit
npm --prefix platform-tests run typecheck
```

`test:unit` needs nothing running. `test:smoke` needs a runtime; connection settings come from `.env.test`, which is gitignored and per-developer (`.env.test.example` shows the shape).

## What is NOT here, and why

**A test that a tool works is not a test that the agent uses it.** A suite that calls `job_plan` directly and checks the return value passes happily while the agent ignores the triage skill and answers inline: the tool works, the agent never called it. That is a real bug we shipped, with twenty green smoke tests over it.

Catching that class needs a real model, so it lives in **`evals/`** and never runs in a battery. If a feature depends on the agent following a skill or a prompt instruction, the test that proves it belongs there, not here.

Hand-run investigation tools -- the `probe-*` scripts and the runtime debug helpers -- live in **`scripts/probes/`**. They are instruments, not tests, and nothing collects them.
