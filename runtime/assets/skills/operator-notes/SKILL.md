---
name: operator-notes
description: "Keep the notes about the operator that every agent here is given, their time zone and their language, with the operator_notes tool. Load when the operator tells you something lasting about themselves (how to address them, what they prefer, who they work with, where they are), asks you to remember or forget such a thing, when their time zone is missing or wrong, or when the language on their card is missing or no longer the one you speak together."
tier: deferred
tags: [operator, notes, profile, preferences, timezone, time-zone, language, voice-notes, transcription, about-me, user]
metadata: { "easy": { "emoji": "🪪" } }
---

# The operator's notes

The notes live on the operator's own contact card, once for the whole instance, and every agent that is not sandboxed gets them in its prompt under `About the operator`. The operator reads and edits the same text on their card on the Contacts page. A sandboxed agent, and any agent in a chat somebody on another instance started, is given the operator's name only.

## The tool

`operator_notes` (load it with `tools_load` if it is not attached):

- `read`: the notes, their `revision`, the section headings, the size against `maxBytes`, the card's `timezone` and `language`, and the browser's `timezoneHint` and `languageHint` (guesses from their browser, never the card's).
- `replace_section`: `section` (a heading's text, any level) and `content` (the new body, without the heading). A heading that is not there is added at the end as `##`. Two sections with the same heading are refused (`not_unique`).
- `append`: `content`, added at the end.
- `set_timezone`: `timezone`, a canonical IANA name such as `Europe/Malta`.
- `set_language`: `language`, a two-letter ISO 639-1 code such as `en` or `mt`.

Both writes need the `revision` from your last read. A `revision_conflict` means someone changed the notes since: read again and redo your change on what is there now. `notes_too_long` means the result would pass the cap: tighten what is there rather than dropping the new fact.

## What belongs here

Lasting facts and choices about the operator that any agent would act on: how they like to be addressed, their role and organisation, the people they work with, how they want answers shaped, standing do's and don'ts. Keep them short, current and grouped under headings; replace a section rather than appending a contradiction. Work history, task state, one-off details and anything secret do not belong here: credentials go in the vault.

The notes are the operator's own text. Change them when the operator asks or tells you something lasting, and say briefly what you recorded.

## The time zone

Agents in the operator's own chats are told to use the operator's local time, from the card's `timezone`, else from their browser's zone marked as a hint; a sandboxed agent and a chat another instance started are not told the zone. Only a canonical IANA name is accepted: `CET`, `GMT+2`, `Malta` or an offset are refused with the nearest valid names. When you are not sure which zone the operator means, ask which city's time they keep; when the card has none and `read` shows a hint, confirm it with the operator before setting it.

## The language

The operator's voice notes are transcribed in the card's `language`; with none set, the transcriber guesses the language of each note, and a short note is easily guessed wrong. Set it from the language you and the operator actually speak together, and change it only when they have switched to another language for good: never because of one message, a quote or a name in another language. A `languageHint` is only what their browser is set to: confirm it with them before setting it. The first-run chat sets it when a new operator joins, through `onboarding_complete`. A code such as `en` or `mt` only: names (`English`), regional tags (`en-GB`) and three-letter codes are refused with the nearest valid codes. The operator sees it on their card but cannot change it there: when they ask for another language, set it for them.

## The team message display

The card also holds how the operator's chats draw messages between agents: show, compact or hide. It is set with its own tool, `team_chat_display`, which any agent has on a turn the operator is driving; `operator_notes` does not read or write it.
