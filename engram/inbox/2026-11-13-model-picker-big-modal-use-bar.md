# The composer's model picker is a big modal with a sticky Use bar (2026-11-13)

Operator ask (Frank): the chat input's model picker becomes a big modal on desktop and mobile, with a sticky bottom bar holding a Use button (grey when the highlighted choice is already the chat's own), and the routing controls move from the header into that bar.

What the chat input opens is `ui/src/components/chat/model-picker/ModelEffortPicker.tsx` over `ModelPickerPanel.tsx`, not `ModelPickerModal.tsx` or `ModelRoutingEditor.tsx` (those serve Settings, the agent page and the cron form). The picker's only routing controls were two rows under the search field: Follow routing and Auto. Scope, failover and pins live in the routing editor and were never in this picker.

What changed:
- A Radix `Dialog` replaces the `Popover`: up to 980 by 760px on a desktop, a full-height sheet (100dvh, slides up) on a phone and in the Sidekick panel.
- A click on a row only highlights it (`highlighted`, the fill); Use applies it, and Enter or a double click on a row applies at once. The draft is `PickerChoice` in `pickerChoice.ts` (a model, Your routing, or Auto), reset to the chat's own choice whenever that moves, at render time.
- `ModelUseBar.tsx` is the bar: a `SegmentedFilter` (This model, Your routing, Auto on a new chat with a ready decision model), one line saying what Use would do, the Use button, and the safe-area inset under it.
- Use keeps the modal open after applying, so the effort control (which applies live to the model in use) can be set straight after. Flip it by closing in `ModelPickerPanel`'s `use`.
- Re-clicking the pinned row no longer un-pins: Your routing then Use does. The unreachable branch is gone from `pickModel`. A queued change is still retracted when the queued model is applied again.
- The window-blur close of the old popover is gone: a modal has no stuck-portal case.
- `ModelInfoModal` opens inside the dialog (its `container` prop), because Radix keeps pointer and focus inside an open modal.

Checking it: `ui/dev-cards/gallery-model-picker.html` (real composer, fake gateway and catalogue) and its shooter `gallery-model-picker.shoot.mjs`; with `SHOTS_AS_BASE64=1` the PNGs come back through a runner's log (`SHOT <name> <base64>`), since a runner's files do not. Do not pipe it through `tail`: the last image is cut.
