# evals

Model-facing evaluation suites and the live scenario drivers that exercise them.

**These never run in a battery.** Every suite here talks to a running runtime with a real model behind it, so a run costs tokens, takes minutes, and can fail for reasons that have nothing to do with the commit under test: a provider rate-limit, a model that worded an answer differently today, a slow tool call. `scripts/test-all.sh` does not list them, and it should not. When you want to know whether the platform still works, run the platform tests; when you want to know whether the *agent* still behaves, run these, read them, and judge.

## What is here

- `agent/` -- the eval suites. Vitest files that drive an agent through a scenario and assert on what it did.
- `agent/helpers/` -- shared scaffolding for those suites (chat trash cleanup, skill routing).
- `drivers/` -- hand-run scenario drivers: the `e2e-*` and `concierge-*` scripts, and the `_camp-*` campaign helpers with their `camp-flows/` FLOW.md fixtures. These are invoked directly with `node`, take arguments, and drive a live runtime.

## Running them

You need a runtime you are allowed to point at, and credentials for a real model. Connection settings come from `platform-tests/.env.test`, which is gitignored and per-developer; `platform-tests/.env.test.example` shows the shape.

```
npm --prefix evals test                 # every eval suite
npm --prefix evals test -- agent/x      # one of them
node evals/drivers/e2e-support-triage.mjs
```

The package borrows `platform-tests/node_modules` rather than installing its own, and its vitest config imports the platform-tests config so both directories resolve `player-one/plugin-sdk/*` the same way. Install once, in `platform-tests`.

## Reading a failure

A red eval is a claim about a model's behaviour, not a proof. Run it again before you believe it, and prefer the diff between two runs over a single verdict. If it is red because the assertion is too tight for a model that is allowed to phrase things freely, fix the assertion; if it is red because the agent did the wrong thing, that is the bug you came for.
