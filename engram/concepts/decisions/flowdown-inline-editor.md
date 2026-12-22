---
created: 2026-04-11
updated: 2026-04-11
---

# Flowdown detail panel inline editor: splice-and-upload, not AST patching

## Decision

The detail panel editor uses a textarea pre-filled with the raw step body, with a save path that splices the edited text back into the raw file content and uploads it. No AST patching, no per-sentence click affordances, no sidecar layer.

## What was proposed first (rejected)

Initial response to "notes area + click any sentence to edit" was an over-engineered plan: an AST patcher that could splice individual sentences, per-sentence click affordances overlaid on the rendered markdown, and a sidecar layer to hold edit state. This would have been complex, fragile, and hard to maintain.

## The operator's correction

"These are just MD files right?" -- this one-line pushback collapsed the entire approach. Flow files are markdown. The step body is a block of text. Editing it is a textarea operation, not a tree operation.

## Implementation (2026-04-11)

**`FlowDetailPanel.tsx`:** edit mode swaps the rendered body for a `<textarea>` pre-filled with `step.body`. Operator types arbitrary markdown.

- ✏️ pencil button: enters edit mode with the full raw step body
- 📝 sticky-note button: if no notes exist, pre-inserts `> **Notes:** \n>\n` at the top (per v1.4 spec), then opens the editor; if notes already exist, enters normal edit mode
- Save/Cancel buttons replace the edit buttons while editing
- Ctrl/Cmd+Enter saves, Escape cancels
- Selecting a different step bails out of edit mode cleanly (no cross-step overwrites)
- Save errors surface as a red box below the textarea

**`FlowdownPane.handleSaveStepBody`:** the save path

1. Splits `rawContent` on newlines
2. Splices `[step.lineStart-1, step.lineEnd)` with the new body lines
3. Joins back, base64-encodes, uploads via `workspace.files.upload`
4. Orchestration event fires -> `useFlowdownFile` debounces 250ms -> re-parses -> diff-flashes the changed step amber via the existing animation hook

**Zero new gateway methods.** The save is splice + upload. The refresh is the existing orchestration event loop. The notes area is the `> **Notes:**` blockquote per v1.4 spec.

**Plumbing changes:**
- `useFlowdownFile` now exposes `rawContent: string | null` so the save path can splice without a second download
- `StepView` (in `flowdown/lib/parseBlocks.ts`) gained a `body: string` field so the detail panel has the raw step body to pre-fill the textarea
- `FlowDetailPanel` gained `onSaveStepBody?: (stepName, newBody) => Promise<void>` prop that `FlowdownPane` implements

## Tradeoff note

Per-sentence click-to-edit was explicitly not built -- the textarea covers arbitrary edits. The operator can edit any sentence by editing the body. No conflict resolution when the LLM edits a flow mid-operator-edit: the splice is line-anchored so the operator's intent survives; any LLM changes show up in the next refresh with the diff flash.

## Related

- [Flowdown project](../projects/flowdown.md)
- [Flowdown spec v1.4 Notes block](../projects/flowdown.md#spec-v14-notes-block-2026-04-11)
- an internal note
