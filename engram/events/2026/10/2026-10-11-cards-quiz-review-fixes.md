> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards quiz review: the node cap now holds at the doors, a question's pick is an option, the question heads itself

Lane cards-quiz's review round (an internal plan (an internal plan, no longer in the tree), "Review round, 2026-10-11"), branch `lane/cards-quiz`, commits `7512ed04c`, `f6cef694c`, `b82b83039`, `1f71782c7`, `c169949fc`. Not merged, not deployed. Follows an internal note.

## What changed that other lanes will meet

- **The 400-node cap is enforced now** (`LIMITS.maxRenderedNodes`). The canon's `checkRenderedNodes(card, data)` refuses a card that draws more than 400 nodes once its lists are expanded, at the outermost list it repeats a component over, with how many items fit (`at most 57 of these 100 fit`), else at `/components`. It runs at `ui_show` (`runtime/src/ui-cards/validate.ts`, after `checkBoundLists`), in `validateCardStructure` when given data, and at `ui_update` (`planCardUpdate`, `UI_UPDATE_SIZE_MESSAGE`). Until now it had no caller outside tests, so any template card past 400 nodes was stored. A recipe or a test that shows 100 rows of five parts each is now refused.
- **The media check refuses a walk it could not finish.** `collectMediaSlots` (`runtime/src/ui-cards/media.ts`) returns `complete`; it stopped at 400 visits and `checkCardMedia` passed the rest unread, which let a raw IP through on the back of the 100th flashcard. Reads (`resolveCardMedia`) walk up to 25 times the cap, as the canon's list walk does, so a card stored before the gate is still read whole.
- **`ui_update` holds a question's pick to its options** (`checkQuestionPicks`, `UI_UPDATE_PICK_MESSAGE`), as the press door always did for a tap. A typed answer is set as the matching option's value, or the question is closed with no pick.
- **A heading of h1 to h3 at the top of a card is the card's own head**: the chat draws neither the record's title nor its summary (`ui/src/components/ui-cards/chat/head.ts`). The quiz question is an h4 so its "Question n of N" and running score are drawn. `frame.ts` frames a choice with a reveal as the question, rows or pictures alike.
- **A deck's rest pose stops at depth 5** (`DEEPEST_POSE` in `CardStack.tsx`): any deck is as wide as six cards (327 px in the gallery), inside a 390 phone.
- **The fluency harness can ask for words**: a task with `expect.words` and no `recipe` leaves the recipe's section out of its message and fits only when the reply holds no card (`run.mjs`, `prompts.mjs`); `quiz-explain` is the first. The full matrix is 219 cells.

## Before live rounds of the quiz on dev-host

Notes the skill invites go to the shared `~/.1p/custom-skills/quiz/NOTES.md` (ruling 88 names the skill's NOTES.md; the coordinator reviews them), which every agent's next quiz load reads. Test chats write there and leave `YYYY-MM-DD-quiz-*.md` result notes that the skill reads back as the operator's history. Back both up and clear them before a round, put them back after. The steering round cleaner covers neither.

## Current retrieval

- an internal note
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
- an internal note
