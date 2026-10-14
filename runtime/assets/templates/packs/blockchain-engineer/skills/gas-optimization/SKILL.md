---
name: gas-optimization
parent: solidity-core
description: "Gas field notes — warm/cold slots, packing that backfires, EIP-3529 dead refunds, transient-storage traps, and the L2 calldata inversion."
metadata: {"player-one": {"emoji": "⛽", "always": false}}
disable-model-invocation: true
---

# Gas optimization — cheaper, never weaker

solidity-core owns the basics (calldata over memory for read-only external params, cache storage in memory, never buy gas with a security property). Don't repeat them. This is the non-obvious layer: where the model is counterintuitive and where the "optimization" is a trap.

## The real cost model is warm/cold, not slot count
Since Berlin (EIP-2929) the dominant variable is whether a slot/account was already touched *this transaction*. Cold SLOAD is 2100 gas, warm is 100 — a 21x gap. SSTORE: zero→nonzero ~22,100 (cold), nonzero→nonzero ~5,000, same-value or repeat-write ~100. So reason about **access order**, not just "how many slots." Touch a slot once early and every later access is nearly free.

## Storage packing backfires more than people admit
Packing only pays when the slot would otherwise be a *cold* SSTORE/SLOAD. Once a slot is warm, unpacking two fields with shift+mask can cost MORE than two separate warm SLOADs (100 each). Concretely: if a hot function reads two packed fields via masking on an already-warm slot, you've added compute to save nothing. Pack fields that are read/written *together* in the same call; leave a field that only appears in view functions in its own slot — it costs nothing during state-changing calls. Pack to `uint24`/`uint40` not the tightest type, so a later upgrade can reuse the slot. Memory struct packing is pointless — memory is ~3 gas/word.

## Refunds are effectively dead (EIP-3529)
Clearing a slot refunds only ~4,800 gas (was 15,000) and total refund is capped at 1/5 of the tx gas used; SELFDESTRUCT refunds are gone. Do NOT design clear-on-exit patterns or "gas token" tricks around refunds — the math no longer works.

## Access lists (EIP-2930) rarely net positive
Pre-declaring a storage key costs 1900 gas and saves only 2000 on a cold SLOAD → net ~100, so you need ~24 keys before it beats the calldata. `tx.to` and the called contract are already warm — declaring them just burns calldata. Mostly useful to unbrick contracts with hardcoded `{gas: N}` stipends, not to save gas.

## Transient storage is a sharp tool (EIP-1153, Cancun)
TSTORE/TLOAD are ~100 gas and discarded at tx end — a reentrancy lock drops from ~5,000 to ~100. The trap: TSTORE *succeeds under 2300 gas* where SSTORE reverts. Code that relied on the 2300-gas `transfer()`/`send()` stipend being too small to mutate state is no longer safe — transient writes can run inside that stipend, opening a new reentrancy vector. Rule: clear transient state before any external call that can re-enter, and never let a transient value outlive the call frame that set it.

## On L2 the optimization inverts
On rollups L1 calldata is 90–99% of the bill; execution gas barely matters. Optimize *bytes*, not opcodes: zero calldata bytes cost 4, non-zero cost 16, so ABI zero-padding a 20-byte address into 32 wastes ~48 gas/arg. Send `uint40` not `uint256` where it fits, drop redundant params (hardcode constants), and lean on chain-specific compression (Arbitrum Brotli, address-table indices). Post-4844 blobs shifted the ratio but calldata still dominates. An optimization that wins on L1 (saving SLOADs) can be noise on L2 — and vice versa.

## Always verify
Measure with `forge snapshot` / `--gas-report` before and after — a single mask can dwarf a slot saving, and gas intuition is wrong often enough that an unmeasured "optimization" is just unaudited complexity.

Go deeper: [Understanding gas costs after Berlin (fvictorio, HackMD)](https://hackmd.io/@fvictorio/gas-costs-after-berlin) and [ChainSecurity: TSTORE low-gas reentrancy](https://www.chainsecurity.com/blog/tstore-low-gas-reentrancy).
