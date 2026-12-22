---
created: 2026-04-10
updated: 2026-10-19
---

# panel_command tool

Since 2026-10-13 `panel_command` keeps only its in-tab commands (such as the Flowdown focus, zoom and subflow commands; check `runtime/src/agents/tools/panel-command.ts` for the exact current set); opening and closing panels moved to the `panels` tool, and `panel.open` and `panel.close` below describe the retired single-slot pane (an internal note).

A plugin tool the LLM calls to steer the operator's right-panel UI. Built alongside the Flowdown visualiser but designed as a general right-panel control channel.

## Shape

Single tool: `panel_command`. Dispatches a structured UI command payload. The tool does no I/O -- it validates the input and returns the payload. The UI's tool-complete handlers pick it up and dispatch through the relevant UI bus/listener.

This decoupled bus pattern avoided threading another React context through the layout host, which would have been invasive.

## Commands

Flowdown-specific:

- `flowdown.focus_step` (requires `stepName`)
- `flowdown.zoom_fit`
- `flowdown.zoom_in`
- `flowdown.zoom_out`
- `flowdown.reset_view`
- `flowdown.clear_selection`
- `flowdown.open` (requires `workspaceId` + `.flow.md` path)
- `flowdown.push_subflow` (requires `workspaceId` + `.flow.md` path)
- `flowdown.pop_subflow`

General:

- `panel.close`
- `panel.open` (requires a supported `tool`; currently includes `forge`)
- `page.navigate` (requires a root-relative path and is used by Site Assist after consent)

## Validation

`createPanelCommandTool()` in `runtime/src/agents/tools/panel-command.ts` does per-command validation:

- `focus_step` requires `stepName`
- `flowdown.open` / `flowdown.push_subflow` require `workspaceId` and a path ending in `FLOW.md` (V2 layout: `flows/<name>/FLOW.md`), and the `workspaceId` they answer with is the one access resolution returned, not the one the caller passed
- `provider.approval` requires `providerId`; `forge.select_template` requires a `templateId` the agent-template registry knows, and `forge.gallery.filter` needs `templateIds` or `domains` rather than a raw `query`
- `panel.open` requires a supported `tool` enum value
- `page.navigate` requires a root-relative application path
- Other commands have no extra requirements beyond the command name

Schema lives in `runtime/src/agents/tools/registry/tool-schemas.ts` as `PanelCommandInput`.

Command names live in two places and must stay in sync: the `PanelCommandInput.command` enum and the exported `PANEL_COMMANDS` set in `runtime/src/agents/tools/panel-command.ts`. The enum is an AJV pre-handler gate, so a command present in the Set but missing from the enum fails before the handler runs with an allowed-values error. `runtime/src/agents/tools/panel-tools.test.ts` reads the two lists against each other in both directions.

## Decoupled event bus pattern

`ui/src/components/flowdown/panelCommandBus.ts` is a tiny EventTarget-like bus. `FlowdownPane` subscribes on mount and handles the command on its `FlowCanvas` ref (`panToStep / zoomToFit / zoomIn / zoomOut / resetView`).

**Subscription gotcha:** the first version put `canvasRef.current` in the subscribe effect deps. Wrong -- refs do not trigger re-subscribe. Moved to subscribe once per `handleSelectStep` change and read `canvasRef.current` live inside the callback.

## Registration

Registered in `plugin/src/register-agent-tools.ts`, which reaches the gateway module through the `player-one/plugin-sdk/player-one-panel-tools` migration seam. Deployable piece of the Flowdown visualiser build -- the UI runs locally but the gateway half has to be deployed.

## Files

- [runtime/src/agents/tools/panel-command.ts](../../../runtime/src/agents/tools/panel-command.ts) -- `createPanelCommandTool()`, `PANEL_COMMANDS`
- [runtime/src/agents/tools/registry/tool-schemas.ts](../../../runtime/src/agents/tools/registry/tool-schemas.ts) -- `PanelCommandInput`
- [ui/src/components/flowdown/panelCommandBus.ts](../../../ui/src/components/flowdown/panelCommandBus.ts) -- UI-side bus

## Related

- [Flowdown visualiser right-panel](../decisions/flowdown-visualiser-right-panel.md)
- [Silent LLM context](../decisions/flowdown-silent-llm-context.md) -- reverse direction: UI state -> LLM
- an internal plan

## History

- 2026-04-10: Created for Flowdown panel steering.
- 2026-06-16: Added `page.navigate` and the two-list validation trap.
- 2026-07-01: Added generic `panel.open({ tool })` for Forge visualiser
  unification.
