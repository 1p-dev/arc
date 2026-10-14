---
name: contract-testing
parent: solidity-core
description: "Foundry invariant/fuzz field notes: handler design, the fail_on_revert trap, and the visibility gap that lets a green suite test nothing."
metadata: {"player-one": {"emoji": "🧪", "always": false}}
disable-model-invocation: true
---

# Contract testing — a green invariant suite often tests nothing

solidity-core already says: state invariants first, assert exact reverts, run fuzz/invariant before audit. This is the layer below that — the Foundry-specific reasons your invariant run passes while exercising none of the dangerous paths.

## The visibility gap (the one that bites)
A passing invariant run proves nothing until you confirm the fuzzer actually reached the code. With `fail_on_revert = false`, every handler call can revert silently and the run goes green having tested air. Countermeasures, not optional:
- Add a call-summary: increment `calls["deposit"]++` per handler and dump counts in an `invariant_callSummary()`. A function showing ~0 successful calls means your bounds/preconditions are wrong, not your code.
- Turn on `show_metrics = true` to see per-function revert ratios. A handler reverting >80% of calls is contributing nothing.
- `try/catch` inside a handler counts as a revert to the fuzzer (foundry-rs/foundry#5956) — it silently kills that path.

## fail_on_revert is a discipline, not a setting
Run bounded handlers with `fail_on_revert = true` *first*: any revert now surfaces a bad assumption in your `bound()` logic. Only once that's clean, graduate to an *unbounded* handler with `fail_on_revert = false` to flush out the assumptions your bounds hid. Skipping the bounded phase is how teams ship "tested" code where the fuzzer never got past input validation. Caveat: `fail_on_revert` has historically misbehaved with `vm.warp`/`vm.roll` in handlers (#6694, #5726) — confirm it actually fails on a planted bug.

## Handler design that moves the needle
- Target **only** the handler wrappers (`targetContract(address(handler))`), never the protocol directly — raw targeting is too-random and burns the budget on calls that can't compose into an exploit.
- Use `bound(x, min, max)`, not `vm.assume()`. Rejections waste runs; if you're hitting `max_test_rejects`, the fix is tighter `bound`, not a bigger reject ceiling.
- Rotate actors with a `useActor` modifier + `prank`, and compose multi-call sequences in one handler (mint→deposit) so the fuzzer reaches states a single-call handler can't.
- Time doesn't pass on its own — call `vm.warp`/`vm.roll` inside handlers for anything yield/interest/auction-based.

## Invariants that catch real money
Solvency (`sum(userBalances) <= totalAssets`) and supply (`sum(balances)==totalSupply`) are table stakes. The ones that catch exploits: share-price monotonicity across deposit/withdraw, and a sequence like `deposit → donate directly to vault → deposit 1 wei → withdraw` that breaks the inflation/donation class unit tests never reach.

## Know the engine's ceiling
Foundry's unguided fuzzer genuinely fails to break deep multi-step invariants that coverage-guided fuzzers crack out-of-the-box (devdacian's comparison: Foundry stalls on the Omni 16-invariant and token-sale cases; Medusa breaks them). Two responses: enable coverage-guided fuzzing via `corpus_dir` (Foundry v1.3+), or run the same handler suite under Medusa/Echidna for a real protocol. Don't trust a 256-run pass — ≥10k in CI, ≥100k pre-deploy, and persist the corpus so CI keeps the hard-won sequences.

Go deeper: devdacian/solidity-fuzzing-comparison (auditor-in-the-trenches, tool-by-tool failures); horsefacts/weth-invariant-testing (the canonical handler/ghost-variable walkthrough).
