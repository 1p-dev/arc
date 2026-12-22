---
created: 2026-04-09
updated: 2026-04-09
---

# Flowdown: markdown formatting is part of the syntax

## Decision

Flowdown files (`.flow.md`) must use proper markdown formatting as load-bearing syntax, not just cosmetic presentation. Introduced in spec v1.1 (2026-04-09), enforced by linter rule Y1.

## Required formatting

- **Keywords in bold:** `**IF**`, `**STOP**`, `**RUN FLOW:**`, etc.
- **Error handlers in blockquotes:** `> **ON ERROR:** handle it`
- **Branch content as list items:** `- do the thing`
- **Identifiers in backticks:** `` `handle-new-enquiry` ``
- **Top-level handlers** must be bold, uppercase, and in a blockquote

## Rationale

- A Flowdown file opened in any markdown viewer looks like the doc it should be -- bolded keywords, quoted handlers, indented branches. Non-programmers can read and edit the flows.
- The linter uses the markdown structure as part of its parser. Bold keywords are unambiguous anchor points; blockquotes cleanly delineate error handlers from body; list items mark branch content; backticked identifiers are unambiguously references.
- List items get a +2 indent boost in graph analysis. This preserves nesting without requiring the author to hand-count spaces, and matches how a markdown renderer visually indents nested lists.

## Impact on the linter

- Y1 enforces the whole formatting requirement.
- Parser treats markdown tokens as syntax tokens, not decoration.
- Graph analysis depends on list-item indent boost; removing it causes nested branches to appear as top-level.

## Related

- [Flowdown project](../projects/flowdown.md)
- [Flowdown linter](../tools/flowdown-linter.md)
- Commit `d070de8`: feat(flowdown): markdown formatting is now part of the Flowdown syntax
