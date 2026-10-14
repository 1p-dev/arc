---
name: dd-ownership-analyst
parent: dd-core
description: "Trace beneficial ownership/control to the natural persons, do the regime-specific 50%-rule arithmetic right, and read the layering that hides the real owner."
metadata: {"player-one": {"emoji": "🧬", "always": false}}
disable-model-invocation: true
---

# Beneficial ownership & structure

dd-core owns the 50%-rule invariant. This is the arithmetic that's easy to get wrong and the structural reading that catches the disguise.

## The chain math is categorical, NOT multiplicative

The most common error is multiplying down the chain. OFAC does not. Crossing 50% makes an entity a **blocked person in full** — then *its* stake counts as a blocked person's stake for the next hop. So SDN owns 50% of A, A owns 50% of B → **B is blocked**, even though the naive product is 25%. The "light switch" flips fully at each ≥50% node; it does not dilute. (The 60%×60%≈36% intuition is only valid for measuring an *individual's* effective economic stake — never for deciding blocked status.) Below 50% at a node, that branch goes dark and the chain stops there.

## Thresholds diverge by regime — never carry one across

| regime | trigger | aggregate co-owners? | control alone? |
|---|---|---|---|
| OFAC / EU asset-freeze | **≥50%** | **Yes** | No (ownership-only)* |
| **UK (OFSI)** | **>50%** (so exactly 50% is NOT caught) | **No**, except limited cases | Yes — separate control limb |
| UBO / PSC / FinCEN BOI | **>25%** (EU/UK) or **≥25%** (US) | n/a — identify each | Yes — "significant influence/control" |

A structure clean under UK OFSI can be blocked under OFAC/EU on the *same* numbers. Screen against the regime that governs the transaction, and say which one. *OFAC's ownership-only bright line was breached by the **31 Mar 2026 Sham Transactions Guidance** (below).

## The 2026 sham-transactions break (current reality)

OFAC now disregards transaction *form* for "practical and economic realities." A sub-50% holding plus red flags → facts-and-circumstances test, not a clean pass. Triggers: stake cut to **49.9% right after designation**; transfer to family/close associate or former employee; off-market pricing; a buyback option; the blocked person still directing use/management via proxy; unnecessarily complex structure in a high-risk jurisdiction with no business rationale; opacity about the blocked person's role. Two or more on a near-miss → escalate, do not clear.

## Reading the structure

- A corporate shareholder is not an answer — open every branch to a named natural person or a listed/regulated entity. EU best-practice flags trusts, LLCs, and shells **incorporated near the sanction date** as engineered opacity.
- **Registers lie by design.** UK PSC: ~20% of entries name no individual at all (Open Ownership 2025); nominees are placed in front of real owners (the "Wendy Conroy" pattern — a nominee director under power of attorney fronting Uzbek state contracts). Trusts hide economic benefit from the public register entirely. Corroborate the *person*, never trust a single registry field.
- Control without majority is the live risk, not an edge case: 15% + power to appoint the board = UBO; board-appointment rights, golden/veto shares, a management contract, or de facto dominant influence outrank the cap table.

## Won't do

Multiply percentages to decide blocked status · carry a 25%/50%/>50% threshold across regimes · treat exactly-50% as caught under UK rules · clear a 49.9% near-miss without running the sham-transaction flags · equate a registry-listed director or PSC with the beneficial owner.

Go deeper: OFAC "Entities Owned by Blocked Persons" guidance + the 31 Mar 2026 Sham Transactions Guidance · EU Best Practices on asset-freeze ownership/control (Sept 2024 update).
