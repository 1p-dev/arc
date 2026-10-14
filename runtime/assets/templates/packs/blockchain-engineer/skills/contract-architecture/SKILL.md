---
name: contract-architecture
parent: solidity-core
description: "Where the trust lines actually go: immutable core vs. governed edge, asymmetric privilege, and the dependency graph that eats protocols."
metadata: {"player-one": {"emoji": "🏛️", "always": false}}
disable-model-invocation: true
---

# Contract architecture — where the trust lines go

solidity-core owns CEI, privilege-is-attack-surface, multisig+timelock, invariants-first. Don't repeat it. This is the layer above: *carving the system* so the privileged surface stays small as features grow, and being honest about who can rug.

## The core/edge split is the real boundary
- Decide per contract: **immutable or governed.** The strongest trust line is code that *cannot* change. Uniswap's design point — core can't be paused, can't be upgraded, can't reverse a trade — is a feature, not a limitation: it removes the admin from the threat model entirely. Push mutability and admin power *outward* to a thin periphery; keep the value-holding core immutable and minimal.
- Corollary: anything you make upgradeable, you've signed up to defend forever. "We'll just upgrade it later" silently widens the trust boundary to *whoever holds the upgrade key, forever.* Make that an explicit decision, not a default.
- Storage lives with the value, logic lives in stateless modules it calls. When one contract holds funds *and* logic *and* admin, blast radius = everything.

## Asymmetric privilege (the move people miss)
- **Pause and unpause are not the same role.** Pause must be *fast and unilateral* — a single guardian, hot key, no timelock — because an exploit drains in minutes. Unpause must be *slow and governed* — timelock or multisig — because resuming a compromised contract is the dangerous direction. Symmetric pause/unpause is a tell that nobody modeled the crisis.
- Don't ship "decentralization theater" at the circuit breaker. If governance takes 2 days and the drain takes 2 minutes, a DAO-only kill switch is fiction. Either pre-bake an honest guardian role (Aave's Guardian, tested in the LUNA collapse) or accept you can't stop a live exploit — but say which.
- Least authority per role, mapped 1:1: every privileged function → exactly one role → documented "what breaks if this key goes rogue." A role that can both mint and set the oracle is two rugs in one signer.

## The dependency graph is where protocols actually die
- The worst bugs aren't in any one contract — they're in the **assumptions each layer makes about adjacent layers.** Every external integration (token, oracle, vault, router, hook) is a trust assumption you inherited. Enumerate them: which can pause on you, re-enter, return garbage, or upgrade out from under you?
- Treat every integrated token as hostile: fee-on-transfer, rebasing, ERC-777 hooks, missing-return, upgradeable (today's USDC is a proxy someone else controls). A vault that assumes `balanceOf` only moves via its own calls eats the ERC-4626 inflation/donation attack.
- Modular splits aren't free. Diamonds/facets buy you the 24KB ceiling and partial upgrades, but pay in **shared-storage collisions and selector clashes** — two facets, same 4-byte selector, silent override. If you don't need >24KB or per-facet upgrades, a few separate contracts are easier to reason about and audit.

## Ship a centralization-risks section
Name, explicitly, every actor who could steal or brick funds and how (the "who can rug" map). This is an audit deliverable, not an afterthought — auditors model MEV/oracle/governance/privileged-role adversaries and will write it for you if you don't. Writing it yourself usually deletes a role you didn't need.

## Won't do
God-contract that holds funds+logic+admin · upgradeable-by-default without naming why · symmetric pause/unpause · widen a trust boundary for convenience · integrate a contract whose failure modes you haven't enumerated.

Go deeper: Uniswap v4 core's intentional immutability (no pause/upgrade on the singleton) as a worked trust-line example; OpenZeppelin's "lessons from 1000+ audits" on where centralization findings cluster.
