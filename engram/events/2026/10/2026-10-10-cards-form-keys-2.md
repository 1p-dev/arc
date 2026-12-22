> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The Required line, Done alone and an answered form read back (lane cards-form-keys-2, 2026-10-10)

The rest of lane cards-form-keys ported by hand onto today's FormFlow and Button, on `lane/cards-form-keys-2` from `main` at `b619c2409`. Lane file: an internal plan (commits, measures against the demo, live runs, the original twelve commits and where each stands). The original lane's twelve commits sit on `lane/cards-form-keys`, whose rebase is still stopped half way in `<lanes-dir>/cards-form-keys`; its lane file and engram note never reached main.

## What it is now

- **A held field says "Required".** A required field draws no mark (the demo draws none; the control keeps `aria-required`). When Enter, Continue or Send is held by a missing field, FormFlow names it (`FormHeldContext`, `components/form-context-b.ts`), `useFormField` returns `held`, and FieldShell (`RequiredLine`, `components/field.tsx`) draws "Required" with the circle alert in the danger tone, in the field's live checks block, 12 px on an 18 px line, 6 px under the control, as the demo's help line sits. Only the first missing field; gone when filled; a failing check speaks instead.
- **A key's change to the form body takes no move.** Measured (`components/shared-b.tsx`) takes a height a key brought before the frame paints, whether `dep` named it or its ResizeObserver saw it, and stops a spring still running; FormFlow marks a key's hold as well as a key's move (`instant`) and a pointer down clears it. Without this the Required line's own height change sprang, and a quick Enter after it slid the body to the next step (ruling 51).
- **Done alone, whatever the frames do.** The measured Button (the demo's roll) lands its roll and width on a timer as well as on Motion's last frame (`LAND_MS` 450 ms); a button leaving a locked card is `data-leaving` (disabled, aria-hidden, out of the tab order), faded in `styles/motion.css` and unmounted on a timer, never a presence exit. UiCardEntry remembers the answer this page sent (`passed`, at its round and revision) ahead of the chat's row while the card is pending or answered.
- **An answered form reads back.** `answered` on the FormFlow context; FieldShell's `answer` draws `AnsweredField`: the question muted and the answer beside it, the demo's review facts (13 px on 19.5, 16 px between columns, 27.5 px row pitch), "Not given" when empty; a vault field reads "secret" when this page captured it, when it is required, or when the chat's answer row names `__vault/<name>` (`lastCardSecrets`, `chat/transcript.ts`, passed as UiSurface's `answeredSecrets`). A merely read-only form keeps its controls.

## Gotchas

- The card data never holds `__vault/*` (the runtime refuses to seed it and `answerData` skips it), so after a reload only the chat's answer row says which secrets were sent.
- On dev-host today the button did not bounce and Done stood alone on main too: the answer-jump lane's optimistic row carries the press, so the chat's row exists before the card goes pending. The timer and CSS exit are a guard for the slow-frame page the original lane measured (frames 100 to 500 ms apart around an answer, seen again live here at 100 to 200 ms).
- To test a page with stalled frames, stub `requestAnimationFrame` in `vi.hoisted` before Motion loads: `motion-dom`'s frame loop captures it when its module is evaluated (`components/Button.stalled.test.tsx`).
- To test a measured box in jsdom, stub `HTMLElement.prototype.offsetHeight` from what the box shows and fire a hand-made ResizeObserver (`components/form-held-body.test.tsx`).
- A measured pill that is unmounted and drawn again (a withdrawn answer) must be fitted as it attaches (the ref callback), or it draws 0 px wide.
- Pair a form frame by frame (a rAF log of focus, step transforms, body height and footer top around each key), not only at rest: the one regression here showed nowhere else. `ui/dev-cards/gallery-form-keys-2.shoot.mjs` and `.local/cards-shots/form-keys-2/live-form-keys-2.mjs` do it.

## Still open

- Ctrl or Cmd with Enter in a several-line field does not move a form on (main returns on any key in a `textarea`); the original lane had it.
- The form body still clips at rest (`.uc-measured { overflow: hidden }`); the original `34bfe51f4` held the clip only while something moved.
- An answered form reads back the step it was sent from, not every step as the demo's review does; a skipped or dismissed form reads back its seeded values.
- `product-picture.test.tsx` "names an authored fit" fails on main since `cd8d5375e`.

## Current retrieval

- an internal note
- an internal note
- [UI cards: touch targets, focus, semantics and tone contrast](../../../concepts/projects/ui-cards-accessibility-and-tone-contrast.md)
