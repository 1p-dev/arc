---
created: 2026-08-21
updated: 2026-08-21
---
# Tests pin structure, not taste

Operator ruling, 2026-08-21, verbatim: "dont need to put the anthropic change in tests (we dont do that usually) - but we do need to test that models come with a proper default from the catalogue".

It arrived as a correction to a coordinator instruction that the policy test **is** the policy statement and should be re-expressed as "Claude high, others medium". That was wrong for this codebase's practice, and the correction is worth more than the change that prompted it.

## The rule

**A chosen value is a product decision. Pinning it in a test makes every future taste change a test edit, and a test that must be edited to permit an intended change teaches nobody anything.**

So value-specific assertions go. The old invariant literally named "defaults GPT and other adjustable models to medium" and went for the same reason as the new one would have.

## What to keep and strengthen instead

The structural invariants, which are what is actually worth protecting:

- Every curated row **has** a default.
- That default is a **member of that row's own levels**. A row can never default to something it cannot express.
- The default resolves **from the catalogue**, not from any hardcoded table elsewhere. The pre-2026-07 xhigh id lists in `thinking.shared.ts` are the trap this guards.
- An uncurated reasoning model still gets a valid derived default.

Tests proving the catalogue value **reaches the wire** stay, because that is mechanism rather than taste. They assert "whatever the catalogue says for this row", not the literal word.

## Related

- an internal note -- the change that produced the ruling.
- an internal note
