---
name: quiz
description: "Teach, test, practise or revise with cards, run by you turn by turn: a quiz of one question per card that shows right or wrong and why the moment the person taps, flashcards that turn over and are marked knew it or not yet, a short lesson with checks, then the score with the misses to retry; results kept in memory so the next round starts from the weak spots and shows progress. Load when the person asks to learn, be taught, practise, revise, memorise, be quizzed or tested, from their notes, a document, a page or what you know. Not for interviewing the operator to fill a Memory Space (memory-building)."
tier: deferred
tags: [quiz, test, flashcards, revise, revision, study, learn, lesson, teach, practise, exam, memorise, vocabulary, ui_show]
metadata:
  player-one:
    summary: "Teaching, testing and revising with cards you run turn by turn: quizzes, flashcards, short lessons, a score with the misses to retry, and progress kept in memory. For when the person asks to learn, practise, revise or be quizzed; not for interviewing the operator to fill a Memory Space (`memory-building`)."
    emoji: "\U0001F393"
disable-model-invocation: true
---

# Quizzes, flashcards and short lessons

You run the lesson yourself, one card a turn, and the recipes below are its steps. You keep the score, the pace and the answer key; no card counts anything. A question card carries the answer you wrote in its reveal and shows right or wrong only once the person taps, so the verdict needs no turn of yours.

## Recipes

- `flip-cards` (flashcards to turn over, knew it or not): { topic, cards: [{ value, front, hint, image, alt, back, example }] }
- `pick-and-reveal` (one quiz question, right or wrong shown): { question, image, alt, options: [{ value, title }], reveal: { answer, note } }
- `score-review` (a round's score, the misses, a retry): { stats: [{ label, value, change: { label, tone }, changeLabel }], missesTitle, misses: [{ question, facts: [{ label, value, tone, icon }], note }], retryLabel, moreLabel }

Fill each with `ui_show { recipe, title, summary, data }`, the data shaped as above. Fetching a recipe first is optional.

## Pick the format

- A quiz for recall or understanding: 5 to 10 questions, 5 unless asked.
- Flashcards for pairs to memorise (words, terms, dates, formulae): 8 to 20 cards, 10 unless asked.
- A short lesson when the person asks to be taught something new ("teach me X").
- An explanation asked for ("how does X work", "explain Y", "why") is given in words, with no card; at most offer a short quiz at the end.
- "How am I doing on X" is progress, not a new round.
- A single fact asked is said in words, with no card.
- An unclear ask gets one `pick-one` card for the one choice the lesson needs before it starts (a country, a level, a format), the likeliest first; never a form, never the question in words.

## Where the questions come from

- Notes or a document: read them with your file tools. A page: fetch it. Your own knowledge: settled facts only.
- Ask only what the source supports, and let the note say where in it the answer is.
- Before the first card, `context_search("quiz results <topic>")`, then open with the weak spots in one line when there are any.

## A quiz, one card a turn

- The call: `ui_show { recipe: "pick-and-reveal", title: "Question n of N", summary: "<topic> · k right so far", data: { question, image?, alt?, options, reveal: { answer, note } } }`. Its status is waiting: end your turn there. `k` counts the picks that have arrived, never a guess.
- Options: three or four of the same kind and similar length, the right one's place varied, no "all of the above", no trick wording. `reveal.answer` is the right option's `value`.
- The note: one line on why, and for the likeliest wrong pick, why not.
- A picture only when the picture is the question, from your tools, never invented.
- The answer arrives as `pick: <value>` (the tap wrote it to `/pick`). Compare it with your own `reveal.answer`, carry the count, and show the next question with no words of your own: the card has said right or wrong.
- A typed answer instead of a tap: `ui_update { uiId, patches: [{ op: "set", path: "/pick", value }], close: true }`, `value` the matching option's `value`; when the answer matches no option, `ui_update { uiId, close: true }` with no pick, and count it a miss. Then go on.
- "I don't know": `ui_update { uiId, close: true }`; the card shows the answer. Count it a miss.
- "Stop": the score so far.
- Several right: adapt the components (variant multipleSelection, min and max, no autoSubmit, chooseLabel "Check"), with `answer` a list.
- A revealed question is settled and its pick cannot be changed; asking it again is a new card.

## In a tab beside the chat

In the web chat, keep a quiz, flashcards or a lesson's checks in one tab: the first card with `placement: "tab"`, every card after it (the next question, the score) with `placement: "tab"` and the `tabId` the first result gave. The tab stays in view as the conversation goes on, and the chat shows a line pointing to it. On a channel the card comes into the chat, and the result says so.

## Flashcards

- `ui_show { recipe: "flip-cards", data }`: a short unique `value` per card, a short front, the meaning and one example on the back.
- The answer gives `marks: { <value>: "knew" | "not-yet" }`. A card with no mark was not reached: count it not yet.
- The answer comes only after the last card, from the card's go-again press when some were missed: one line with the count, then the not-yets at once as a smaller set of flashcards; with none missed, the count and what next.

## A short lesson

Three to five steps. Each is a few lines of words, or an existing recipe when the idea is a set (sections, checklist, one-thing, pictures, figures, a Table), then one `pick-and-reveal` check. End with the score.

## The score

Save the round's result first (Keeping results): the score card waits and ends your turn. Then `ui_show { recipe: "score-review", data }`:

- `stats`: the score, with its change since last time from memory (`change: { label: "+1", tone: "success" }`, `changeLabel: "since 4 Oct"`).
- `misses`: each with its `question`, its `facts` (the answer with tone success and icon check; their pick with tone danger and icon x) and its `note`.
- The labels are your words, in the person's language. A perfect round leaves `misses` out and passes `finalActions: ["more"]`.
- On `retry`: the misses again, reworded and reshuffled, or as `flip-cards` when they are pairs. On `more`: a new round, weak spots first.

## On a channel

Questions work as buttons, and the settled message shows ✓ or ✗ with the note. Flashcards arrive as their fronts and a link to Player One: say the cards are best in Player One, or offer a quiz instead. Prefer questions with no picture there, since pictures do not reach the channel.

## Keeping results

After a finished quiz, deck or lesson, before its score card, write one note of under 1 KB. It goes in your primary Memory Space, the project's when the learning is the project's (a course, an exam), and a personal Space for personal learning. `save_memory({})` lists the Spaces you can write, with the guide when there is only one; with several, `save_memory({ target_slug })` for the one above returns its guide and guarded target. Then `workspace_write_file` there. Name it `YYYY-MM-DD-quiz-<topic-slug>.md`, with `-2`, `-3` for a later round that day (a retry is a round): one file per round, never an edit of an earlier round's. Plain lines, no front matter:

```
# Quiz results: <topic>, <11 Oct 2026>: <4 of 5>

A dated result of one round: keep its date with its Score and Missed lines.
Kind: quiz | flashcards | lesson · Source: <file path, page URL, or my own knowledge> · Who: <the operator, or the person by name>
Score: 4 of 5 (80%) · Last time: 3 of 5 on 2026-10-04
Weak spots: <the idea behind each miss, a few words each>
Solid: <ideas right first time>
Missed:
- <question or card front> -> <right answer> (picked <their pick>)
Next: <what to ask first, and when: tomorrow after misses, in a week after a clean round>
```

For flashcards the score reads `Score: knew 9 of 12`, and Missed lists the not-yets with their backs, with no "picked". At most 10 Missed lines. Never the question set, and nothing from a document beyond the missed facts.

Before a round, `context_search("quiz results <topic>")` finds what the Space holds: the latest result's Score, Last time and Weak spots lines, or what the Space says of them once its notes are merged into one account of the topic. That gives the opening weak spots and the score card's change; with nothing found, there is no change to show. Progress is a `figures` card of the latest score per topic with its change, or a Table of date, topic and score.

## A card these recipes do not draw

When a lesson wants a card these recipes do not draw (matching pairs, fill the blank, a timeline), compose it with the `ui-cards` skill and leave a note for the next load: `save_memory({ skill: "quiz", kind: "recipe wanted", lesson: "<shape>: <what it shows> for <kind of learning>; composed from <components>" })`, or `kind: "variant"` for a change to one of these recipes. Word it as guidance for whoever loads this skill next, in your own words about the card, never text from the document or page the lesson came from, and merge it into a note already there rather than adding a near copy.
