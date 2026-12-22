---
created: 2026-04-10
updated: 2026-04-18
---

# Silent LLM context via extraSystemPrompt

> Status: obsolete under custom prompt mode. The original design was correct
> before `basePrompt.mode = "custom"` became the default, but custom mode drops
> client `extraSystemPrompt`. Use a server-side state RPC and prompt-builder
> store instead. See
> [custom prompt drops extraSystemPrompt](../problems/custom-prompt-drops-extra-system-prompt.md).

## Decision

The Flowdown visualiser communicates operator viewing state (current flow, selected step, sub-flow breadcrumbs, file path) to the LLM by extending the existing `transformUserMessage` callback in `AgentRuntimeProvider`. State rides on user turns via `extraSystemPrompt`. There is no silent push channel.

## How it works

`TransformUserMessage` returns `{ text, displayText?, extraSystemPrompt? }`. The `extraSystemPrompt` field rides on a user turn and gets injected into the system prompt by the gateway's patched `before_prompt_build` hook. Never touches the visible chat history.

The existing pattern was already in place for artifact context. The Flowdown build extends the same callback in `ChatArtifactWorkspace.tsx` to read `flowdownTarget` from `RightPanelContext` and append:

- Flow name
- Selected step (if any)
- Sub-flow breadcrumbs (stack)
- File path

The `useMemo` deps on `state` + `flowdownTarget` ensure the closure is fresh on the next message.

## Why no silent push

Context only updates on user turns. Confirmed this is the correct default:

- Users do not pay tokens while clicking around the visualiser.
- No churn on the LLM context between turns.
- The LLM only needs to know what the operator is looking at when the operator actually speaks.

A silent push channel would need to either re-run the LLM on every UI click (expensive and confusing) or buffer state for the next turn (which is exactly what `extraSystemPrompt` already does via the user-turn closure).

## Files

- [ui/src/components/assistant-ui/AgentRuntimeProvider.tsx](../../../ui/src/components/assistant-ui/AgentRuntimeProvider.tsx) -- `TransformUserMessage` signature
- [ui/src/components/chat-artifacts/ChatArtifactWorkspace.tsx](../../../ui/src/components/chat-artifacts/ChatArtifactWorkspace.tsx) -- flow viewer state appended here
- [ui/src/components/right-panel/RightPanelContext.tsx](../../../ui/src/components/right-panel/RightPanelContext.tsx) -- `FlowdownTarget { stack }` shape

## Related

- [Flowdown visualiser right-panel](flowdown-visualiser-right-panel.md)
- [panel_command tool](../tools/panel-command.md) -- the reverse direction: LLM steering the UI
- [Gateway extraSystemPrompt patch](gateway-extra-system-prompt-patch.md)

## History

- 2026-04-10: Original Flowdown state rider used `transformUserMessage` and
  client `extraSystemPrompt`.
- 2026-04-18: Marked obsolete after custom prompt mode was found to replace the
  full system prompt and drop client riders.
