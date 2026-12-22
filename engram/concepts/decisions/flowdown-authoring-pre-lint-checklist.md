# Flowdown Authoring Pre-Lint Checklist

Flowdown writer behaviour should prevent repeated linter catches for simple
source-shape mistakes. The linter remains required, but the authoring skill now
requires a manual pre-lint pass before calling `flowdown_lint`.

This was added after a simple email-count flow repeatedly needed linter fixes
for issues the writer should have caught:

- `## Trigger` combined manual and possible future scheduled activation.
- An `**IF**` branch had unindented actions, making branch scope ambiguous.
- Ordinary prose began with `If`, causing the parser to treat it like a
  Flowdown decision.

The source authoring skill at `plugin/skills/flowdown/SKILL.md` now tells
writers to check:

- exactly one trigger mode;
- future trigger or schedule ideas outside `## Trigger`;
- bold uppercase decision keywords;
- two-space indentation under decision branches;
- no ordinary prose starting with `If`;
- `**RETURN**` and `**STOP**` only as terminators;
- one meaningful business phase per step.

The intended effect is that first drafts pass lint more often without weakening
the linter. The linter is still the enforcement layer and should keep rejecting
ambiguous source.
