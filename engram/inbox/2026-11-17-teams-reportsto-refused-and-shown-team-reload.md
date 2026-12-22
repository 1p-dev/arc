---
date: 2026-11-17
kind: event
tags: [teams, reportsTo, rpc-schema, INVALID_REQUEST, Value.Errors, team_list, show, shown, chat history, truncation, CHAT_HISTORY_TEXT_MAX_CHARS, CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES, jsonResult, details, readShownTeamId]
topic: The teams wire refuses reportsTo with the reason; a team shown in the chat survives a reload because its answer leads with shown and stays under the history's row cap
---

# reportsTo refused, and a shown team that survives a reload (2026-11-17)

Follow-ups to `2026-11-17-teams-without-reporting-lines.md` and `2026-11-17-teams-ui-team-view-and-org-chart.md`.

## reportsTo

- `teams.create` and `teams.member.set` no longer take `reportsTo`: the closed TypeBox objects refuse it as an unknown key. The column `team_members.reports_to` stays for rollback images.
- Every malformed `teams.*` frame now names its first fault and its JSON-pointer path (`Value.Errors(...).First()`, `rpc.ts`). A key in `RETIRED_TEAMS_RPC_KEYS` (`rpc-schema.ts`) gets its reason instead of "unexpected property". The path is the caller's own key text, so it goes through `echoTeamText` (`validate.ts`: cut to 120 characters, controls, line breaks and bidi characters replaced): it reaches the gateway's ws log too.

## Why a team card vanished after a reload

- The web chat draws a team under a `team_list` call only when the result says `shown: "chat"`. The UI reads the result's text, never its details (`ui/src/lib/message-converter.ts`).
- History cuts a text block at 100,000 UTF-16 units, keeping the head (`chat-history-policy.ts`), and drops a whole transcript row past 128 KiB (`chat-history-index.ts`, checked on the raw row's byte length before sanitising). A cut JSON text no longer parses, and a dropped row has no text at all.
- **`jsonResult` stores the payload twice**: pretty-printed in the text and again as `details`, and the row cap counts both, in bytes. A four-byte script (emoji, many CJK characters) roughly quadruples the bytes of a field whose limit is counted in characters.
- The fix: a `show: "chat"` answer leads with `shown` and then the team, id first; leaves out members' descriptions (up to 4,000 characters each, which the card never reads: it draws from `teams.get`); and its details are only `{ shown, teamId }` (`textResult`). A team of 50 at every limit in four-byte characters is about 103 KB. `readShownTeamId` also reads a cut result by its head.
- Any other tool whose result the chat reads to draw something after a reload has the same exposure: keep what the UI reads at the head of the text and keep the row small.
