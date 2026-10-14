---
name: deployment-ops
parent: solidity-core
description: "Mainnet deploy/handover field notes: why simulation lies, how to verify a Safe tx-hash before signing, and the monitoring stack that's actually live in 2026."
metadata: {"player-one": {"emoji": "🚀", "always": false}}
disable-model-invocation: true
---

# Deployment & ops — the part that isn't in the script

solidity-core covers deterministic deploys, multisig+timelock handover, and verification-on-deploy. This is the operational reality those one-liners hide.

## Deploy: simulation is not broadcast
- A `forge script` that simulates clean can still revert mid-broadcast. Simulation runs against one state snapshot; broadcast sends txs sequentially against live state with real gas. Classic failure is impl-then-proxy where tx2 depends on tx1's effects.
- When a broadcast tx fails, the deployer nonce still advances — so every later CREATE address shifts. `--resume` then redeploys to *different* addresses than you computed. Treat a partial broadcast as a dirty deploy: re-derive addresses, don't blindly resume.
- L2 gas estimation is wrong by construction: forge estimates execution gas but omits the L1 data/blob component (Optimism, Base, Arbitrum). Pad or set gas explicitly or the tx underfunds and reverts.
- CREATE2 ≠ fully deterministic in forge: linked **libraries** deploy with plain CREATE, so their addresses (and any bytecode linking them) drift unless you CREATE2 the libraries too. Use the canonical deterministic-deployment proxy `0x4e59b44847B379578588920cA78FbF26c0B4956C` (present on most chains) for cross-chain address parity.
- CREATE2 address squatting: anyone can frontrun your deploy to a precomputed address on a chain where you haven't deployed yet. Never trust a counterfactual address until you've confirmed the deployed bytecode hash, not just that code exists there.

## Verification: the metadata trap
- Bytecode-mismatch on Etherscan is almost always the solidity **metadata hash** (the CBOR trailer), not your source. Single-file/multi-file submission silently uses compiler defaults; only **standard-JSON input** lets you reproduce the exact `metadata.bytecodeHash` setting from deploy. Pin the full `solc` long version (`0.8.x+commit.<hash>`), exact optimizer runs, and the `viaIR` flag — any drift fails the match.
- Verify on Sourcify too, not just Etherscan; a *full* (not partial) Sourcify match proves source↔bytecode↔metadata reproducibility, which is what a verifying user actually checks.

## Handover: the front-end can lie to your hardware wallet
- Radiant ($50M, Oct 2024): malware showed legitimate data in the Safe UI while Ledgers blind-signed a `transferOwnership`. Signers saw a hash they couldn't read. The fix is procedural, not a better wallet.
- Before any signer approves: independently recompute the EIP-712 **safe-tx-hash** (`pcaversaccio/safe-tx-hashes-util` or `Cyfrin/safe-hash-rs`) and confirm it matches the hash on the hardware-wallet screen byte-for-byte. The Safe front-end is untrusted; the hash is the source of truth.
- For high-value ops, verify on a separate clean device and run a Tenderly/local-fork simulation of the *exact* calldata — three independent checks (digest, HW screen, execution) must agree before signing.
- Thresholds that survived contact: a low signer ratio is a liability (Radiant was 3-of-11 → attacker only needed 3). Post-incident norms land near 4-of-7 with a **72h** upgrade/ownership timelock. Separate upgrade authority from withdrawal/treasury authority — one Safe should not control both.

## Monitoring: stack reality, not "set up alerts"
- OpenZeppelin Defender is end-of-life: maintenance mode since 30 Jun 2025, full shutdown 1 Jul 2026. Build on OZ **Monitor/Relayer OSS** or **Tenderly** (auto-detects EIP-1967/1167 proxy impl changes). Don't reach for Defender.
- An unmonitored timelock is theater — Beanstalk's timelock was the control that should have caught the governance attack and nobody watched it. Alert on every queued timelock op, every `transferOwnership`/`upgradeTo`/`pause`/role grant, and oracle staleness — and route to a human who can act *inside* the delay window.
- Pause is a depreciating asset: private mempools/MEV let attackers land the exploit before your pause tx mines. Pause buys cleanup time, not prevention — design assuming the first malicious tx already landed.

Go deeper: Trail of Bits, "Maturing your smart contracts beyond private key risk" (2025-06-25); Cyfrin, "Verify Safe Multi-Sig Wallet Signatures" (Radiant post-mortem walkthrough).
