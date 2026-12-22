---
date: 2026-11-14
kind: decision
tags: [routing, agent-models, default-order, also-used-automatically, model-switch, routing-list, effort-button, billing-phrase, gallery, playwright, pointer-coarse, routing-experience, 4.0.29]
topic: Routing experience lane 6: Agent Models' Default tab on the routing list, with "Also used automatically" in groups by account, each model with its one switch
---

# The routing experience, lane 6: Agent Models (2026-11-14)

Plan: an internal plan and frame 6 of `details/routing-experience-mockups.md`; build plan lane 6.

## What Frank said, and the answer

- "Ugly up down arrows": the chain editor (`ModelRoutingEditor`) now draws on lane 4's `RoutingList` with `line={false}`. Grip, Alt with the arrow keys, the row's quiet menu; no arrow buttons anywhere.
- "Not routable drag area is tiny", "titles ugly", "no item can occupy both lists", "Agent Models shouldn't really have not routable": the lower list is gone from the Default tab. Under the order, `AlsoUsedAutomatically` groups every connected chat model NOT in the order by provider, each model with a `Switch`. A model is in the order or in a group, never both (the groups take `exclude` = the order's catalogue keys).
- "The effort dropdown is ugly": each chain row has lane 4's `EffortButton` (the chat picker's own control, a popover; a sheet on a phone).

## How a switch writes

One switch per model for chat, `routing.model.setSwitch({kind:"chat", modelKey, switch})` (`useRoutingApi().setModelSwitch`). `routing.get` gives `notRoutableModels` (blocked, "never") and `allowedModels` ("always"). The page holds them as `ChatSwitches` and updates them after its own write (`withSwitch`), so a switch answers at once while `models.list`'s `decidedBy` is stale.

The rule as the page asks it (`lib/chatModelSwitches.ts`, the runtime's order): off (ignored or switched off: the switch cannot move), allowed, the account kept out, blocked, nothing. What a flip writes (`switchWrite`):

| Account for chat | Turn on | Turn off |
| --- | --- | --- |
| used automatically | null (takes the block away) | "never" |
| kept out | "always" (asks once when it can bill) | null |

A provider is kept out when every `onboard.status` row of it says `routable: false`; with no row, a model's `notRoutable.level === "account"`.

Adding a model to the default order is the operator's yes for it: a kept-out account's model writes "always" first, asking with `BillingConfirmDialog` when its phrase can bill; a blocked model writes null first. Only then the chain. A rule's chain keeps the old refusal (a blocked model may lead, not follow), with "Use it automatically" writing null.

## Gotchas

- The routing list's row is named `<name>: details` (lane 4's `RoutingRowView`), not the old `<name> — model information`; tests that found editor rows by the old name were updated (`account-kind-labels`, `routing-chain-account-kind`, `model-availability`).
- A note wrapper `<span>` around a single chip makes `textContent` of the wrapper equal the chip's word, so tag-order tests that collect every `span` by text count it twice. Put the chips straight in the row's note.
- `AutoPickToggle` calls `useModelPurposes`, which needs `useGatewayStatus` and `gateway.on` on any mock of `@/gateway/hooks`.
- Headless Chromium with `hasTouch` and `isMobile` did not match `(pointer: coarse)` in a plain `chromium.launch` context, so the `[@media(pointer:coarse)]` 44 px targets measured 32 to 36 px. Launch the phone browser with `--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1`. `Emulation.setEmitTouchEventsForMouse` makes Playwright's `click` hang.
- The admin `ModelPickerModal` nests the capability badges' buttons inside its row button (a React DOM-nesting warning). Older than this lane, left as it was; the gallery shooter ignores that one warning.

## Where

`ui/src/components/settings/AgentModelsDefault.tsx`, `AlsoUsedAutomatically.tsx`, `ui/src/lib/chatModelSwitches.ts`, `ui/src/components/ModelRoutingEditor.tsx`, `ui/src/gateway/routing.ts`. Gallery: `ui/dev-cards/gallery-routable-3.html` and its shooter, which measures no sideways scroll, each model drawn once and 44 px targets on a phone.
