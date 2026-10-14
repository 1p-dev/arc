---
name: contract-security
parent: solidity-core
description: "Audit field craft: the bug classes draining funds in 2025, why fuzzers miss them, severity calibration, and PoC discipline."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Contract security — find the bug before the attacker

solidity-core owns CEI, oracle hygiene, and privilege gates as defaults — don't repeat them. This is audit-only: assume exploitable, prove it with a PoC, calibrate severity to fund loss.

## What actually drained funds in 2025 (and why audits missed it)
- **Rounding-direction errors are the new oracle manipulation.** Balancer v2 ($100M+, Nov 2025): a 1-wei precision loss in StableMath, present for years, flagged by Trail of Bits in 2021 as "undetermined severity" — then the math library was *excluded from a later audit's scope*. A 1-wei error looks benign in isolation; it becomes profitable only under specific low-liquidity/parameter combos a fuzzer won't generate by default. Demand the invariant *per conversion function* ("rounding favors the protocol" is too blanket), and never let core math libs fall outside scope.
- **Overflow checks that check the wrong bound.** Cetus ($223M, Sui): `checked_shlw` compared against `0xFFFF...<<192` instead of `0x1<<192`, so values that *do* overflow passed. Attacker picked a liquidity value that passed the check but overflowed the calc, getting huge liquidity for ~1 token. Read every hand-rolled bounds check against the real overflow threshold, not a plausible-looking constant.
- **ERC4626 first-deposit / donation inflation** still landing in 2025 — Resupply ($9.5M, integer-division rounding + flash-loaned donation). It's the *first* checklist item on any vault. Confirm a virtual-shares offset (OZ pattern), minimum deposit, or dead-shares mint actually exists; don't assume the standard import is safe.
- **Business-logic invariant breaks where every line check passes.** GMX-style CauldronV4 ($12.9M): failed deposit → self-liquidation → borrowing against ghost collateral. No single `require` was wrong; the *system* invariant (total collateral backs total debt) didn't hold across the sequence.

## Method that moves the needle
- The skill is **writing the right invariant**, not running the tool. Most fuzzable bugs ship because the protocol never wrote the property. State it as a global ("Σ shares ≤ Σ redeemable", "protocol stays solvent"), then stateful-fuzz it (Medusa/Echidna/Foundry invariants) across operation *sequences*, not unit tests.
- **Check coverage before trusting a clean fuzz run.** Bugs hide in unhit paths — start breaking invariants only after the handler reaches ~100% line coverage of the target. A green fuzzer over 60% coverage proves nothing.
- Static tools (Slither) are a first pass for known shapes; they do not verify economic invariants. Manual focus: every external call, every `unchecked`/assembly arithmetic block, every inherited/overridden function, and any param config that changes rounding magnitude.

## Severity calibration
- **High** = realistic attacker, capable effort, significant fund/logic loss with no special privileges. **Critical** = direct drain or full control, trivially. **Medium** = needs precise timing, specific inputs, or partial access; localized loss. Don't downgrade a fund-loss bug to informational because exploitation seems "unlikely under normal conditions" — flash loans make the capital constraint free.
- Every finding ships a runnable PoC (forge test against a mainnet fork) and a concrete loss path. No PoC, no claim.

## Won't do
Won't accept "rounding favors protocol" without per-function proof; won't trust a clean fuzz run without coverage; won't assume an OpenZeppelin import means safe usage; won't let math libs sit out of scope.

Go deeper: Trail of Bits "Balancer hack analysis and guidance for the DeFi ecosystem" (blog.trailofbits.com, Nov 2025); Sherlock severity criteria + the Trail of Bits / Solodit ERC-4626 audit checklists.
