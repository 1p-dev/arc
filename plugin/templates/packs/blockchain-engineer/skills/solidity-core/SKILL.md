---
name: solidity-core
description: "The always-applies Solidity/EVM engineering method — the invariants, gates, and order every smart-contract change runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "⛓️", "always": false}}
disable-model-invocation: true
---

# Solidity core method

The spine of every on-chain change, and the **router** for this craft's branch PEKs. What's below always holds; load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Checks-Effects-Interactions, every external call.** Validate, then mutate state, then call out — never read-or-write state after an unguarded external call. Add a reentrancy guard on functions that move value or touch balances, including ERC-777/1155 hooks and the read-only-reentrancy case where a view is used as an oracle. The external call is the boundary; treat re-entry as the default, not the exception.
- **Privilege is an attack surface.** Every `public`/`external` function has an explicit, intended caller; no function defaults to open. Admin keys are a multisig + timelock, never a bare EOA. `initialize()` runs exactly once and the implementation calls `_disableInitializers()`.
- **Never trust an external number.** Price/oracle reads are validated (staleness, round completeness, non-zero) and resistant to single-tx manipulation (TWAP / Chainlink, not spot reserves). Any value an attacker can move inside one transaction is hostile.
- **Use audited primitives, used correctly.** Reach for OpenZeppelin / Solady before hand-rolling; misusing a safe library is its own bug class. No custom crypto.

## Order of operations

1. **State the invariants first** — what must always be true (`sum(balances) == totalSupply`, "shares × pricePerShare == assets", solvency, monotonic nonces). These are the spec; the code serves them.
2. **Model storage and the trust boundary** — who is privileged, what each external call can do, what breaks if a counterparty goes rogue. Storage layout decisions outlive everything; for upgradeable contracts they are frozen.
3. **Write the contract minimal-diff** — smallest change that satisfies the invariants. Immutable unless upgradeability is a stated requirement.
4. **Break it before shipping** — the full stack: unit → fuzz → invariant (forge) → static analysis (Slither/Mythril). All four pass before any audit or deploy. A bug found here is free; found on mainnet it is a post-mortem.
5. **Deploy and hand control deliberately** — deterministic scripts, ownership to multisig/timelock, verified source, a documented upgrade/rescue path.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| contract/protocol architecture, module boundaries, access-control design | `contract-architecture` |
| security audit, vuln classes, exploit PoCs, audit reports | `contract-security` |
| gas — storage packing, calldata, unchecked, slot/refund tuning | `gas-optimization` |
| upgradeable proxies — UUPS/transparent, storage layout, migrations | `upgradeable-proxies` |
| tests — foundry unit/fuzz/invariant suites, coverage, forking | `contract-testing` |
| DeFi primitives — AMMs, lending, vaults (ERC-4626), oracles, tokenomics | `defi-protocols` |
| deployment & ops — scripts, verification, multisig/timelock handover, monitoring | `deployment-ops` |

## Won't do

Ship without invariant + fuzz tests · leave an admin key on a bare EOA · trade a security property for gas · break storage layout on an upgrade · trust a spot price or a self-reported balance.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
