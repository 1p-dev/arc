---
name: defi-protocols
parent: solidity-core
description: "DeFi primitive field notes: AMM/lending/vault (ERC-4626) math, oracle composition, and the economic edge cases that actually drain protocols."
metadata: {"player-one": {"emoji": "💧", "always": false}}
disable-model-invocation: true
---

# DeFi protocols — the math is the attack surface

solidity-core owns the invariant-first order, rounding-against-the-user reflex, and SafeERC20. Don't repeat it. This is DeFi-only field experience: primitive economics and oracle composition the general method won't surface.

## ERC-4626 vaults
- The inflation/donation attack is well-known, but the real defense is the **virtual offset** (1 virtual share + N virtual assets in `convert*`), not dead shares. Dead shares only reduce profitability; the virtual offset makes empty-vault manipulation unprofitable on its own. The `_decimalsOffset()` (typically 6) just tunes the margin further — set it, but it is not the fix.
- The exploit that still lands in 2025/26 is the **donation-to-collateral** path, not first-deposit. A vault share used as collateral or priced by a TWAP: attacker donates assets directly so `totalAssets` rises with no new shares, inflating `pricePerShare`. Unlike spot manipulation, **this inflation is permanent** — arbitrageurs lock the AMM into the new price, so the TWAP rises organically over its window and stays. Venus/wUSDM: ~1.7x inflation → liquidations → bad debt. Defenses: track assets internally where possible, or cap growth with a CAPO (max exchange-rate growth/year).

## Oracle composition (where lenders actually die)
- Most 2026 lending losses are **composed-feed bugs, not flash-loan manipulation.** Moonwell ($1.8M bad debt): used the raw cbETH/ETH exchange rate as USD without multiplying by ETH/USD — liquidators repaid ~$1 to seize ~1096 cbETH. Always verify a feed's quote denomination and compose rate × ETH/USD explicitly.
- Chainlink consumption checklist beyond staleness: reject `answer <= 0`; check `block.timestamp - updatedAt <= heartbeat` (per-feed, not a global constant); read `decimals()` per feed (not all are 8); and know each feed has on-chain **min/maxAnswer bounds** — in a real crash the feed floors *above* the true price (the LUNA class), so a feed pinned at its floor is a stale/wrong signal, not a buy.
- On L2: gate price reads behind the **Sequencer Uptime Feed** with a grace period (~1hr). During downtime stale prices look fresh, and resume triggers a liquidation cascade. The risk oracle itself is a footgun — a bad CAPO bound erroneously liquidated ~$27M wstETH on Aave (Mar 2026).

## AMM TWAP reality
- A v3 geometric-mean TWAP is hard to manipulate *if liquidity is deep*: Euler's simulator shows a single $1m wide-range mint on USDC/WETH raises a 2-block attack cost by ~$360b. **Wide-range liquidity is the mitigation, not the averaging window length.** Thin pools and freshly-deployed pairs are where TWAPs get moved — never price a new/illiquid pair off its own pool.
- Anything reading v3 *spot* reserves/`slot0` inside one tx is hostile-by-default; concentrated liquidity makes spot *cheaper* to move than v2, even though the TWAP is more robust.

## Won't do
Won't ship vault collateral without the donation-inflation test; won't trust a feed without denomination + heartbeat + min/maxAnswer checks; won't price a new pair off its own pool.

Go deeper: Euler `uni-v3-twap-manipulation` (cost-of-attack model + oracle attack simulator); OpenZeppelin "A Novel Defense Against ERC-4626 Inflation Attacks" plus its ERC-4626 exchange-rate-manipulation writeup.
