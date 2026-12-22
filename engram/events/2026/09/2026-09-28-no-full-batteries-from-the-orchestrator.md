> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# No full batteries from the orchestrator: changed lanes only

**Ruling (operator, 2026-09-28):** the orchestrator doesn't run full batteries.

**Rule:**
- Before a tag, the orchestrator runs only the lanes the change touches: `-f lanes=<list> -f boot_matrix=no -f with_e2e=no`, on the exact merged sha.
- The full suite (every lane, the boot matrix and e2e) runs once, automatically, as the tag's Release battery. That is the full run; don't add another before it.
- "One big battery at a time" is not permission to start one. The orchestrator doesn't dispatch full batteries at all, unless the operator explicitly asks for one.
- Don't dispatch a second battery on a sha that already has one running. The workflow cancels the earlier run for the same ref.

**Why:** full batteries are slow and expensive, and the operator's release loop already says "re-test the battery (only changed)". The orchestrator ran full batteries anyway for v0.3.261, v0.3.263, v0.3.267 (twice) and v0.3.268.

**How to apply:**
- Pick lanes from the files changed: runtime areas map to the runtime-* lanes, plus tc-runtime and tc-tests; UI maps to ui and tc-ui; skills and platform tests map to tests-unit.
- The operator's dev machine (dev-host) may get an untested merge when the operator asks. Fix whatever the checks find afterwards.

## Current retrieval

- an internal note
- an internal note
