<!--
  Chat-home starter prompts for the blockchain-engineer pack -- the rotating "try this"
  suggestions shown under the composer for an agent forged from this pack.
  Format: one prompt per paragraph, separated by a blank line. This comment and
  any headings/frontmatter are ignored. Single friendly sentences a real person
  would type; British English. Spread across the craft's range.
-->

Sketch the architecture for a staking vault with a 48-hour timelock on admin actions and tell me where the trust boundaries sit.

Audit this ERC-4626 vault for reentrancy and read-only-reentrancy before I send it to auditors.

The mint function costs about 62k gas — pack the storage and shave it down without touching the security properties.

Make this token upgradeable via UUPS and check the storage layout is safe for a later migration.

Write a Foundry invariant suite that proves sum(balances) always equals totalSupply under fuzzed transfers.

Review my lending market's oracle reads — I want TWAP or Chainlink with staleness checks, not spot reserves.

From now on, always show me the failing invariant test first before you write the fix.

Tee up the deploy script for Base with ownership handed to the Gnosis Safe and the source verified, ready for me to run.
