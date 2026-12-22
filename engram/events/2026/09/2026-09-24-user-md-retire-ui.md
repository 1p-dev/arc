---
date: 2026-09-24
topic: operator card, timezone picker, USER.md retirement (UI half)
---

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The operator card's timezone and notes in the UI; the agent page loses its User tab

Operator approved the USER.md retirement on 2026-09-24 (design: an internal note). Lane `{usr2}` built the UI half on `lane/user-md-retire-ui`; the runtime half (`{usr1}`, `lane/user-md-retire-runtime`) owns the contract.

## What exists

- `ui/src/components/TimezonePicker.tsx` is the one timezone chooser: a nub-anchored popover over a cmdk list (`shouldFilter={false}`, own search), every zone with its UTC offset and the time there now, sorted by offset then place, the browser's zone first under "Suggested" and badged Detected. Search takes a city, a region or an offset (`+2`, `UTC-5`, `+5:30`, `+0530`, bare `UTC`); a number without a sign is a place search. Pure helpers in `ui/src/lib/timezones.ts`.
- The picker offers Region/City zones plus `UTC` only, never `Etc/*` or bare abbreviations: people keep a place's time. `browserTimeZone()` maps `Etc/UTC`, `GMT` and the other UTC aliases to `UTC`, because the runtime refuses those names (`checkIanaTimeZone`, suggestion `UTC`).
- `ui/src/components/BrowserTimezoneHint.tsx`, mounted once in `App.tsx` beside `OperatorIdentityProvider`, sends `contacts.operator.timezoneHint.set { timezone }` once per gateway connection (the effect keys on the status becoming `connected`, so a reconnect sends again and a re-render does not). Failures are ignored: it is a hint.
- The operator card's editor on Contacts has a "For your agents" section (`ui/src/components/contacts/OperatorCardAgentFields.tsx`): Timezone through the picker, and "Notes for agents" as a plain text area with "X of 32.0 KB" from `agentNotesMaxBytes` on `contacts.operator.get`. Refusals show beside the field in operator words: `invalid_timezone` with the runtime's suggestions as buttons, `notes_too_long`, and `revision_conflict` with "Load the latest notes".
- `ui/src/pages/AgentDetail.tsx` `FILE_TABS` is Role and Agents; the Info tab's pill row carries "Notes about you are on your contact card" (hidden for an agent that runs on another installation).

## Traps worth keeping

- `contacts.list` rows never carry `agentNotes` or `agentNotesRevision`, so an editor opened from the list row would show empty notes. The page prefers the card's own read (`contacts.operator.get`) for the card's id, and re-reads it whenever the editor opens on it.
- Agents write the notes too. The editor takes a fresh read at render time (the ui/AGENTS.md derived-state idiom) for each field whose draft is untouched, keyed on timezone plus revision; an edited draft keeps the revision it started from, so a save over newer notes is refused as `revision_conflict` instead of silently overwriting an agent's append. "Load the latest notes" adopts the latest read and reads again.
- The details update now runs first and alone. A refusal keeps the sheet open with every draft; running the channel tasks in parallel with it (as before) would have applied them, and a second Save would add the same channel twice. Before this change any failure closed the sheet, so its error line was never seen.
- Node 22's `Intl.supportedValuesOf("timeZone")` lists old ICU spellings (`Asia/Calcutta`, `Europe/Kiev`, `Africa/Asmera`) and no `UTC`; a browser may list `Asia/Kolkata`. The runtime accepts both spellings of a Region/City zone, so the picker needs no mapping; `UTC` is added to the list by hand.
- A role sweep over some 420 options in jsdom costs seconds per query: the picker tests read rows by `data-timezone`, and search down before any role query.

## Not done here

- No live browser check: the runtime half was not deployed when this was built.
- The welcome (first-meeting) kickoff in `ui/src/lib/welcomeSession.ts` no longer names USER.md; it tells the agent to read the operator notes in its prompt, which depends on the runtime half putting them there.

## Current retrieval

- [persistent instruction scopes](../../../concepts/decisions/persistent-instruction-scopes.md)
