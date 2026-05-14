# Test-flows bootstrap

A one-shot script that installs the v4 test flows into a workspace's
`flows/` directory.

## Usage

```bash
# By workspace id (looks up localPath in the plugin DB):
node tests/test-flows-bootstrap/install.mjs --workspace <id>

# By absolute path (for non-default DB locations):
node tests/test-flows-bootstrap/install.mjs --workspace-path /path/to/workspace
```

## What gets installed

Four test flows under `flows/_test-*/`:

- `_test-operator-approval` — ask_human round-trip (Pattern A inject)
- `_test-agent-classify` — ask_agent with structured payload + branch
- `_test-batch-pipeline` — self-rearming timer await + cross-invocation state
- `_test-race-asks` — any_of matcher race

Each flow ships with a `bindings.json` (production defaults) and
`bindings.smoke.json` (smoke-friendly overrides).

## After install

1. Open `/manage/flows` → **Library** tab. The `_test-*` rows appear.
2. Ask main to compile each one from chat:
   *"compile _test-operator-approval"*, etc.
3. After compile, hit **Run** on any test flow to fire it.

If any of the four flows fails to run end-to-end, the failure mode is
the diagnostic. Cross-reference with
`planning/runtime-v4/test-flows/README.md` § "What 'running' a test
flow proves".

## Why opt-in

These don't auto-provision on every workspace boot. Auto-provisioning
fights with operator deletes (the boot script would re-add the flow
the operator just removed). Opt-in is simpler. If a future need
arises (continuous health monitoring across deployed workspaces), the
script can be wired into the boot path with idempotent semantics.
