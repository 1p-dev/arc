> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards: the final re-pair of the recipes against the demo (lane cards-polish-2)

Date: 2026-10-08. Lane file: an internal plan (last section). Branch `lane/cards-polish-2`, commit `3fe8ebf09`.

Four renderer rules from the recipes lane's re-pair of all twenty recipes on main, each general:

- A FormFlow step's Column is the demo's form: fields 14 px apart and 14 px over the footer (`.uc-form-step > .uc-column`), field labels on a 1.5 line, a caption right after a field drawn as its help line (12 px, 6 px under it). Required fields draw no asterisk: the demo has none, and the control's `aria-required` carries it (the `.uc-field-req` mark and its rules are gone from `field.tsx`, `CheckBox.tsx` and the stylesheet).
- A Column that opens with an overline over a List is a section: 10 px from label to list, sections 14 px apart; a heading followed by a Row of badges only shares its baseline with the marks, 1 px under it.
- A List whose rows are Rows of texts is a table: cells 9 px over and under each hairline; a first row of Columns that open with pictures is the head, 15 px over and 6 px under.
- Bold inside a head's, a form's or a field's inline Markdown is 600, as the body's `.uc-md` bold (the browser's 700 before).

Measured with `.local/cards-shots/recipes/tools/{shoot-gallery,compare}.mjs` against the demo: every item now within a pixel of the demo except the compare card's height (its pick under the table waits on a canon ruling).

## Current retrieval

- an internal note
- an internal note
