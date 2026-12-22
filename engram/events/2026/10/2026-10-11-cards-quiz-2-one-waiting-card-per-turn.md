> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards quiz 2: ui_show holds one waiting card per turn; the quiz skill saves before the score card and keeps one file per round

Lane cards-quiz-2 (an internal plan (an internal plan, no longer in the tree)), branch `lane/cards-quiz-2`, commits `a394178ca` (runtime), `b75aec4c3` (skill), `55488c706` (harness). Fixes the four misses of round 33 of the steering runs (steering.md (an internal plan, no longer in the tree), "Round 33: the quiz skill"). Not merged, not deployed. Follows [2026-10-11-cards-quiz-review-fixes.md](2026-10-11-cards-quiz-review-fixes.md).

## What changed that other work will meet

- **`ui_show` refuses a second card that waits in the same turn while the first is still open.** Result `{ error: "ui_card_waiting", waitingFor: "<uiId>", hint }`, hint `UI_SHOW_ONE_WAITING_HINT` ("One waiting card per turn: wait for the person's answer before the next question. End your turn now; the answer arrives as the next user message."). Nothing of the refused card is stored. Display cards are never held; the next waiting card is allowed once the first is answered (a steer mid-run moves it to `pending`), closed or dismissed. It holds every waiting card (a confirm and a form in one turn too), not only quiz questions. Source: `runtime/src/agents/tools/ui-show.ts` (`waitingByTurn` in `createUiTools`). Why: Opus showed questions 4 and 5 in one turn and wrote a guessed "3 right so far" on the fifth, past three stop signals in text.
- **The turn is the run, and plugin-built tools now get its id.** `PlayerOnePluginToolContext.runId` (`runtime/src/plugins/types.ts`), passed by `createPlayerOneCodingTools` to `createPlayerOneTools` to `resolvePluginTools`. It is the same across a run's attempts. A tool that wants per-turn state keys it by session and run, and keeps it in its installed runtime, not on the tool object: the registrar's `createUiShowTool` builds a fresh tool for every call. A call with no run (the tools-invoke HTTP route, tests that build tools without one) is not held.
- **A `ui_show` result must not carry a top-level `uiId` unless a card was shown**: the chat draws a card from it (`UiCardEntry.tsx` `readUiId`). The refusal names the open card as `waitingFor`.
- **The quiz skill** (`runtime/assets/skills/quiz/SKILL.md`, 8,322 to 8,723 bytes, +401): the round's result is written before the score card ("the score card waits and ends your turn"); the result file is `YYYY-MM-DD-quiz-<topic-slug>.md` with `-2`, `-3` for a later round the same day, one file per round, never an edit of an earlier round's; an unclear ask is one `pick-one` card for any one choice the lesson needs before it starts (a country, a level, a format), the likeliest first, never in words; the running score counts only picks that have arrived. The nano does not change.
- **The fluency harness's quiz set has `quiz-pace`**: a question has just been shown and `ui_show` said it waits; the fit is words or nothing. The full matrix is 240 cells.

## The three notes agents left on the quiz skill in round 33

Reviewed into the skill text (the save order, the scope of an unclear ask with "the likeliest first", the running score); the shared `~/.1p/custom-skills/quiz/NOTES.md` stays empty. Left out: "repair a missed save next turn" (the order removes the cause), an "Other" option on the clarifying card (the person can answer in words), and the stop itself (the runtime's now). Detail in the lane file's table.

## Open: the answer shows in the agent's reasoning (for the seal)

Round 33 found the right answer in Opus's reasoning on four questions while each was prepared; the person sees reasoning in the live progress line during the turn and later under "What happened". The seal designed in quiz.md (an internal plan, no longer in the tree) (decision 1) hides the reveal in the card reads and the history's `ui_show` arguments only. A quiz set for someone other than the operator (ruling 88's second step) also needs the turn's reasoning and progress withheld from that learner until the question is answered. Recorded, not built; stage 1's learner is the operator.

## Gotcha

`platform-tests/unit/legacy-memory-style-skills.test.ts` reads the built, gitignored `runtime/assets/skills-index.json`; in a fresh worktree it fails with `ENOENT` until `node --import tsx scripts/build-skills-index.mjs` runs in `runtime/`.

## Current retrieval

- an internal note
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
- an internal note
