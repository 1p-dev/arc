---
name: operator-notes
description: "Keeping the operator's lasting profile on their contact card (notes, name, time zone, language, Gravatar) with the `operator_notes` tool. For any non-sandboxed agent when the operator shares something lasting about themselves or how to address them, or their time zone or language is wrong."
tier: deferred
tags: [operator, notes, profile, preferences, name, call-me, timezone, time-zone, language, voice-notes, transcription, about-me, user, notes-for-agents, remember, forget, user-md]
metadata: { "player-one": { "emoji": "🪪" } }
---

# The operator's notes

The notes live on the operator's own contact card, once for the whole instance, and every agent that is not sandboxed gets them in its prompt under `About the operator`. The operator reads and edits the same text on their card on the Contacts page. A sandboxed agent, and any agent in a chat somebody on another instance started, is given the operator's name only.

## The tool

`operator_notes` (load it with `tools_load` if it is not attached):

- `read`: the notes, their `revision`, the section headings, the `intro` (the note's `#` title, when it has one: see `replace_section`), the size against `maxBytes`, the card's `timezone` and `language`, and the browser's `timezoneHint` and `languageHint` (guesses from their browser, never the card's).
- `replace_section`: `section` (a heading's text, any level) and `content` (the new body, without the heading). A section runs to the next heading of its level or a higher one, so a `##` section takes its `###` parts with it: to change one `###` part, name it, not its `##`. The note's `#` title is the exception: it is the intro, only the lines under it before the next heading, and replacing it leaves every other section alone. A heading that is not there is added at the end as `##`. Two sections with the same heading are refused (`not_unique`). A replace that would cut a larger note by more than half (at least 512 bytes) is refused (`removes_too_much`) and nothing is written: name a narrower section, or ask the operator to rewrite the notes on their card.
- `append`: `content`, added at the end.
- `set_name`: `name`, what they asked to be called, as their card should show it.
- `set_timezone`: `timezone`, a canonical IANA name such as `Europe/Malta`.
- `set_language`: `language`, a two-letter ISO 639-1 code such as `en` or `mt`.
- `set_gravatar`: `on`, true or false. Whether the app shows the operator's picture from gravatar.com when their name is their email. It is off unless they ask for it: each fetch tells Gravatar a hash of their email. `read` shows it as `gravatar`.

`replace_section` and `append` need the `revision` from your last read. A `revision_conflict` means someone changed the notes since: read again and redo your change on what is there now. `notes_too_long` means the result would pass the cap: tighten what is there rather than dropping the new fact.

## What belongs here

Lasting facts and choices about the operator that any agent would act on: how they like to be addressed, their role and organisation, the people they work with, how they want answers shaped, standing do's and don'ts. Keep them short, current and grouped under headings; replace a section rather than appending a contradiction. Work history, task state, one-off details and anything secret do not belong here: credentials go in the vault.

The notes are the operator's own text. Change them when the operator asks or tells you something lasting, and say briefly what you recorded.

## The name

The card's name is how the operator appears everywhere: their own messages in every chat, the sidebar, and to the agents and people they connect with. Until they give one they go by Player One. When they tell you what to call them, or ask to be called something else, set it with `set_name` straight away, in the first-run chat as in any other: the app shows it the moment it is set. A full name and a shorter one to use both belong in the notes' About section; the card takes the one they want shown.

## The time zone

Agents in the operator's own chats are told to use the operator's local time, from the card's `timezone`, else from their browser's zone marked as a hint; a sandboxed agent and a chat another instance started are not told the zone. Only a canonical IANA name is accepted: `CET`, `GMT+2`, `Malta` or an offset are refused with the nearest valid names. When you are not sure which zone the operator means, ask which city's time they keep; when the card has none and `read` shows a hint, confirm it with the operator before setting it.

## The language

The operator's voice notes are transcribed in the card's `language`; with none set, their browser's language is used, and with neither the transcriber guesses each note's language, which a short note easily gets wrong. Set it from the language you and the operator actually speak together, and change it only when they have switched to another language for good: never because of one message, a quote or a name in another language. A `languageHint` is only what their browser is set to: confirm it with them before setting it. The first-run chat sets it when a new operator joins, through `onboarding_complete`. A code such as `en` or `mt` only: names (`English`), regional tags (`en-GB`) and three-letter codes are refused with the nearest valid codes. The operator sees it on their card but cannot change it there: when they ask for another language, set it for them.

## The team message display

The card also holds how the operator's chats draw messages between agents: show, compact or hide. It is set with its own tool, `team_chat_display`, which any agent has on a turn the operator is driving; `operator_notes` does not read or write it.
