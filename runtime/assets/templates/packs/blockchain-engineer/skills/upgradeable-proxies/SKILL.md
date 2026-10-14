---
name: upgradeable-proxies
parent: solidity-core
description: "Proxy upgrade traps that brick contracts: slot-0 layout collisions, ERC-7201 migration deadlocks, ghost state, reinitializer ordering."
metadata: {"player-one": {"emoji": "🔄", "always": false}}
disable-model-invocation: true
---

# Upgradeable proxies — the upgrade is where it dies

solidity-core covers the always-on basics (immutable-by-default, append-only storage, `_disableInitializers`, access-gated `_authorizeUpgrade`). This is the proxy-only field experience: the migrations that silently corrupt or permanently brick live state. Reach here only when upgradeability is a stated requirement.

## The v4→v5 layout deadlock (most common 2025 brick)
OZ v4 uses sequential storage; v5 moved to ERC-7201 namespaced storage. A direct v4→v5 impl swap is **not** a safe upgrade and the plugins do not always catch it.
- Mechanism: v4 keeps `Initializable._initialized = 0x01` in slot 0. v5's `initialize()` writes `_name` (a string) into that same slot-0 region. The string decoder reads `0x01` as a long-string marker with length 0, violating the ≥32 invariant → `Panic(0x22)`, which fires *before* the owner slot is written. Now `onlyOwner` reverts for everyone (owner reads as `address(0)`) and `upgradeToAndCall` is itself owner-gated → unrecoverable without chain-level slot surgery. Balances survive but are frozen.
- Don't cross the v4/v5 boundary on a live proxy without a hand-written migration impl that reconciles old slots into the new namespaces, or stay on the v4 layout.

## ERC-7201 is a discipline, not a guarantee
- Namespacing isolates each module's storage so adding a base-contract variable no longer shifts children. But the EVM does not enforce it: a hand-rolled namespace with a wrong/duplicated `keccak256` constant, or mixing a namespaced module with a legacy sequential one, reintroduces the exact collision it was meant to prevent.
- Sequential-era `__gap` arrays and namespaced layouts are different paradigms — converting an existing contract is itself a layout change; diff it as one, don't assume the move is free.

## Ghost state and bytecode constants
- Old slots are not cleared on upgrade. V2 logic that assumes a fresh slot (e.g. `totalSupply == 0` → "first deposit" share math) misreads leftover values; this is a real drain vector (Yearn-class), not theoretical. New code must treat existing storage as adversarial input.
- `immutable`/`constant` live in the **implementation bytecode**, not proxy storage. An upgrade silently changes them, and one impl's value is shared across every proxy pointing at it (fatal for beacon). Plugins flag `immutable` even when it's genuinely safe — understand why before suppressing.

## Initializer & reinitializer ordering
- Each version gets its own `reinitializer(n)` for new state; put `initializer`/`reinitializer` on the *childmost* contract only. In OZ5, `reinitializer(1)` functions may no longer call each other — restructure or it reverts mid-upgrade.
- Versions can skip numbers; running them in order is on you. `_disableInitializers()` sets the version to max, so a locked impl can never be the target of a later `reinitializer`.

## UUPS-specific brick
- Because the upgrade logic lives in the impl, shipping a V2 that drops/renames `upgradeToAndCall` (or breaks its inheritance) makes the proxy permanently un-upgradeable — there's no proxy-admin safety valve, unlike transparent. Confirm the upgrade entrypoint is present on every new impl.

## Won't do
Won't swap v4↔v5 layouts on a live proxy; won't assume ERC-7201 prevents a collision it isn't enforcing; won't trust `immutable` behind a proxy; won't ship a UUPS impl without confirming its own upgrade function survives.

Go deeper: OZ issue #6362 (the v4→v5 slot-0 deadlock writeup, exact slots + recovery), and EIP-7201 (eips.ethereum.org/EIPS/eip-7201) for the namespace derivation you must get exactly right.
