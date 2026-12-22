---
created: 2026-04-26
updated: 2026-04-26
---

# Flowdown one branch chain per step

Flowdown now treats multiple independent top-level branch chains in one step as invalid source, enforced by linting rather than runtime branch-id disambiguation.

Decision:

- Each step may contain at most one top-level `IF` / `ELSE IF` / `ELSE` chain.
- A branch chain starts with one `IF`, may contain zero or more `ELSE IF` clauses, and may contain at most one `ELSE`.
- A second independent top-level `IF` in the same step is a lint error. Split it into a separate named step and connect it with `GOTO` or sequential fallthrough.
- The engine should rely on linting for source validity and should not add fuzzy branch-id routing or condition-token matching.
- A later defensive runtime guard is still reasonable: if an executor reports a branch id that does not exist in the active step's branch map, the engine should fail the tool call rather than silently fall through.

Why:

- A production `zendesk-draft-replies` run had two `ELSE` clauses in one step. The engine assigned both the id `"else"`; the executor reported `branchId: "else"` for the second decision, and the engine routed to the first else branch.
- Supporting multiple independent branch chains with richer ids would bless dense multi-decision steps and push complexity into dispatch rendering, prompts, graphing, audit, and replay.
- Flowdown's design says steps are phase boundaries and linting is the source-validity gate. Separate decisions should be separate engine checkpoints.

Implementation notes:

- `flowdown/lib/rules.ts` L10 is now "One branch chain per step".
- `flowdown/lib/pass1.ts` L10 errors on a second top-level `IF` in one step and on `ELSE` / `ELSE IF` without a preceding top-level `IF`.
- `tests/unit/flowdown-lint-branch-chain.test.ts` covers valid single-chain, invalid two-chain, and orphan-else cases.
- an internal plan and `plugin/skills/flowdown/SKILL.md` teach the rule.
