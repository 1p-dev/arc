> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Form focus, a form's draft and the viewer's keys (lane cards-forms-3, 2026-10-08)

Three faults from the second live check on dev-host at `e09c68255` (an internal plan, faults 3, 5 and 6), fixed on `lane/cards-forms-3`. Lane file: an internal plan (commits, numbers, shots).

## What was wrong

- **Enter in a form dropped focus on the page body.** Nothing on main broke the form-keys lane's work: it never reached main. The coordinator's rebase of `lane/cards-form-keys` onto `b6a62776c` stopped on a `Button.tsx` and `motion.css` conflict at its third pick (`4752dcf37`) and is still in progress in `<lanes-dir>/cards-form-keys` (detached at `497bb5dbe`, nine picks left), while `5f1260139` logged the merge. On main, Enter called `go()`, which marks the leaving step `inert`; Chrome then blurs the field inside it, and nothing focused the arriving step. Only the focus part was ported here; the Required line, the Done-alone button fix, answered fields as plain text and the body's clip at rest are still only on that branch.
- **A half-filled form reset when the layout crossed the phone width.** `ChatArtifactWorkspace` draws a different `Thread` on a phone (inside its Chat/Preview `Tabs`) than on a desktop (inside a `ResizablePanelGroup`), so crossing 768 px remounts the whole thread and every card in it. The card's engine and its data model, which hold what was typed, are built again from the stored record. A reload did the same.
- **Esc stopped the agent's reply while the picture viewer was open.** assistant-ui's `ComposerPrimitive.Input` defaults `unstable_focusOnRunStart`, `unstable_focusOnScrollToBottom` and `cancelOnEscape` to true. A reply that starts while the viewer is open focuses the composer, and its Esc-to-stop is a Radix `useEscapeKeydown` listener on `document` in the capture phase, so the next Esc stopped the reply and the viewer stayed open.

## What it is now

- `FormFlow.tsx`: a key move (`byKey` while a key is handled, `instant` state) changes the step at once with no slide, `Measured` takes the body's height before paint (`still`), and focus lands on the arriving step's first control in a layout effect of the same commit. Enter, Continue and the right arrow hold a step whose field holds and focus that field.
- `host/draft.ts`: the card's draft in sessionStorage under `uc-draft:<uiId>:<revision>`. `UiSurface` lays the draft's values over the new engine's declared fields before it first draws (`restoreDraft`), writes changes through `dataModel.subscribe` per declared path while the card is open (`writeDraft`, in an effect), and clears on a dismiss or a final action and on a new revision. `FormFlow` reads and saves its step through `FormDraftContext` and clears on its own submit and skip. Only `declaredFieldPaths` (no `/__vault/` binding) are written or read back; a VaultField's secret never enters the data model.
- `lib/modal-open.ts`: one counted "modal open" signal. `Lightbox` holds it, catches Esc on `window` in the capture phase (which runs before Radix's `document` capture listener) and stops it, and brings back any focus taken while open. `components/assistant-ui/thread/composer-input.tsx` (`ComposerTextInput`, used by `composer.tsx`) turns the three assistant-ui defaults off while the signal is held.

## Gotchas

- `stopPropagation` in a `document` capture listener does not stop another `document` capture listener registered earlier; to beat one, listen on `window` in the capture phase.
- A data-model subscription made where the engine is created (a `useState` initialiser) is lost under React StrictMode: its rehearsal runs every effect cleanup once and the initialiser does not run again. Subscribe in an effect keyed on the mounted engine. The gallery runs in StrictMode; the jsdom tests did not until `form-draft.test.tsx` added a StrictMode case.
- jsdom does not blur a focused element inside a subtree that turns `inert`, so a focus test there sees the old field still focused, not the body; assert the field you expect rather than "not body".
- The gallery shooter's "before" runs swap main's file into the worktree for one run (`git show main:<path> > <path>`), shoot, and copy the lane's file back; vite reloads on its own.
- `UiCardEntry.test.tsx`'s first test ("fetches the record by the uiId ... interactive for the owning chat") failed once in a full ui-cards run under `--maxWorkers=1` while other lanes held the box: it waits for the cards chunk's cold lazy import with `findByRole`'s 1 s default. It passed alone and in the next full run; the parity lane saw the same once. Not fixed (the file is the layout-3 lane's while it edits `UiCardEntry.tsx`); a warm-up import in a `beforeAll` or a longer timeout on that first `findBy` would remove it.

## Open

1. The deck's fan (`CardStack.tsx`, the layout-3 lane's while it edits it) is a modal too and does not hold the signal yet: a reply starting while the fan is open can still take focus to the composer. One line, `useHoldModal(open)` from `@/lib/modal-open`, in CardStack.
2. The rest of the form-keys lane (above) needs its rebase finished or redone by the coordinator; its FormFlow commits will conflict with this lane's.
3. The thread remount across 768 px still rebuilds every card (and everything else in the thread). The draft covers a form; a card's other local state (a Tabs selection, a Disclosure) still resets.

## Current retrieval

- an internal note
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
