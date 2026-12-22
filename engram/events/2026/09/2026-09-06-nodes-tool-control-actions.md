# nodes tool: acting on a Sidekick computer's screen

Date: 2026-09-06. Lane: nodes-tool control actions (Sidekick Control verbs).

## What landed

Six `nodes` actions for the Control half of a Sidekick companion, plus the helper module they live in.

- `runtime/src/agents/tools/nodes-control.ts` -- new. Snapshot parsing and the element table, the input params builders, the action document and its one-line rendering, the `ui.verify` predicate and status line, and the refusal wording. Pure logic, so it is testable without a gateway.
- `runtime/src/agents/tools/nodes-tool.ts` -- the actions `ui_snapshot`, `ui_verify`, `input_click`, `input_type`, `input_key` and `input_scroll`, plus `resolveControlWindow` and `sidekickInputResult`.
- `runtime/src/agents/tools/nodes-screen-capture.ts` -- two additive changes: `asId` is exported (one spelling of "a window id may arrive as a number"), and `undeclaredCommandMessage` takes an optional label so a control verb can name a capability rather than a wire verb.
- `runtime/assets/skill-data/sidekick-use/SKILL.md` -- "Acting on the screen", with "Delivered is not done", the foreground, what bites on Windows, and nine refusal rows.

Actions: `ui_snapshot { node?, window, query?, maxElements? }`, `ui_verify { node?, window, exists?|valueEquals?|enabled?|selected?, verifyTimeoutMs? }`, `input_click { node?, window, element?|x,y, button?, foreground? }`, `input_type { node?, window, text, element?, foreground? }`, `input_key { node?, window, keys, foreground? }`, `input_scroll { node?, window, dx?|dy?, foreground? }`.

## Decisions worth keeping

**Delivered is not done, and the result says which.** Mid-lane ruling after research on Cua: `effect: unverifiable` means delivered but unproven, not failed. Cua only confirms a value written through an element (and a window frame) on Windows, so a click, a key and a scroll are unverifiable BY CONTRACT and the next observation decides. A confirmed action reads `input.type confirmed via accessibility on window ...`; an unverifiable one reads `input.click delivered via accessibility (unverifiable) on window ...; verify with ui_verify or ui_snapshot before relying on it`. Only `suspected_noop` and `refused` are refused tool-side, mapped to the `SIDEKICK_ACTION_UNVERIFIED` advisory. The earlier design -- only `confirmed` succeeds -- would have made every ordinary Windows click an error.

**`ui.verify` is the cheap half of "did that work?".** A snapshot costs a table of the whole window; a verify asks one question and answers in one word. `unknown` is a real third answer and is not folded into `unsatisfied`: the computer could not tell, which is a reason to look rather than a reason to conclude nothing happened. Neither `unsatisfied` nor `unknown` ends in "try again" -- pressing the same button twice is how one click becomes two orders.

**The `ui.verify` wire predicate shape is this lane's proposal, not a contract the companion has met.** `{window, predicate: {kind, role?, label?, value?}, timeoutMs?}` with kinds `window_exists`, `element_exists`, `element_value_equals`, `element_enabled`, `element_selected`; `label` matches the way `ui.snapshot`'s `query` does, so one spelling of "find the element" serves both verbs. The verb does not exist in the sidekick repo yet. It needs writing into the planning docs beside the `shell.run` contract, and the Rust side must match.

**The tool param is `verifyTimeoutMs`, not `timeoutMs`.** The flattened `nodes` schema already spends `timeoutMs` on the gateway call.

**`foreground: true` is the whole takeover vocabulary.** It expands to `background: false, takeover: true`, sent together or not at all: `background: false` alone is a refusal the model cannot fix, since it asks for the foreground without putting the prompt up. Absent, nothing is sent and the companion's own background default stands.

**Params are validated before the window is resolved.** A window named by title costs a `windows.list` round trip on somebody's computer; a click with neither an element nor a coordinate is refused before that is spent. A bare number is taken as a window id with no listing at all, which is what every input verb after a snapshot passes.

**A value is counted, not printed, past 40 characters.** A text editor's whole document is a legitimate element value, and printing it turns the element table into a transcript. `(4000 chars)` says there is a value and how big it is.

**Two caps on a snapshot, both stated.** The companion's `maxElements` decides what crosses the wire; 60 rows decide what reaches the transcript. A silent cap would have the model conclude a control it cannot see is not on the screen.

**Refusal wording is split by half, not shared by default.** `SIDEKICK_STALE_ELEMENT` is meaningless from a screenshot and `SIDEKICK_CAPTURE_FAILED` is meaningless from a click, so `SidekickComputer` now carries `control` and the tool picks the mapper. Codes both halves share, `SIDEKICK_MODE_REFUSED` above all, fall through to the Observe wording so the same refusal reads the same whichever verb met it.

## Verification

`pnpm tsgo`, `npx oxfmt` and `npx oxlint --type-aware` clean on the five touched files. 42 tests in `nodes-control.test.ts` and 18 in `nodes-tool.control.test.ts`, plus the existing `nodes-tool.test.ts`, `nodes-screen-capture.test.ts`, `nodes-tool.devices.test.ts` and the skills suites as regression. `nodes-tool.test.ts` was deliberately not edited: the control wiring has its own file, so a shared file stays out of a concurrent lane's way.
