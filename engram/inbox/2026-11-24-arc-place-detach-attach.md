---
date: 2026-11-24
kind: event
tags: [arc, place, detach, attach, reportsTo, TOP_LEVEL_MARKER, leadKeyOf, undo, chat folders, sidebar, subagent]
topic: teammate action=place detaches finished sessions to the top and attaches top-level chats; a detached session's reportsTo is the mark "!top"
---

# teammate action=place: detach and attach (2026-11-24)

Frank (via Dev-host, 21:26): finished sessions off the operator's chat's tree (about 495 below it), but not lost; detach and attach under one name. Code: `sessions/arc-place.ts` (rules), `arc-place-store.ts` (writes), `arc-place-log.ts` (records), `agents/team-chat/teammate-place*.ts` (tool side). Docs: `docs/technical/subsystems/arc.md`, "Re-organising: move and place".

## Decisions and why

- **No lead is a value in `reportsTo`, not a new field.** `leadKeyOf` reads `reportsTo ?? spawnedBy ?? parentSessionKey`, so clearing `reportsTo` puts the session back under its starter. A new field would have meant changing `LEAD_SQL` and so rebuilding `idx_sessions_lead`. The mark `!top` has no colon, so it is never a key: `LEAD_SQL` reads it as a lead no row has. Every place that writes a row whole keeps it: the canonicaliser (it would have become `agent:<id>:!top`), a reset (`storedPlaceOf`), and a backup restore.
- **"Top chat" for attach is `arcApprovedAt`, not "has no lead".** Every chat the operator opens has no lead, so the first version let any of them attach the main chat under itself (found by a fresh review before the PR).
- **Attach takes only what an agent's work made** (Dev-host's ruling on the second look, 25 Nov): a session carrying the mark or with `spawnedBy`, never a chat the operator opened, a channel's chat, or a session whose recorded origin is outside. The operator's own chats are moved with `arc.move`.
- **A detached session is a top-level chat of the operator's by design** (accepted, 25 Nov): wherever "no lead" reads as the top chat, it does too. #208's inside rule keeps a helper of a group, contact's or hosted chat outside by its root (`insideSessionPassesOn`), and a detach re-roots: so a session that rule refuses is not detached (`outside_branch`), and the rule's answer can never turn from no to yes by a detach.
- **Detach purges the subagent registry rows** of the session, as a permanent delete does: the run's controller outranks `reportsTo` in `resolveManagerKey`, so the old manager would have kept kill and steer. A run that ended in the last ten minutes with its announce not done counts as running, so its result is not dropped.
- **Running branches are refused**, the session or anything below it (Dev-host agreed, stricter than the brief): cut off from the chain above, a running branch could not be stopped from there.
- **The sidebar's All view** hides a `:subagent:` key only below a lead (depth > 0), by Frank's word via Dev-host.

## Traps

- The teammate tool's description and parameters are capped by `teammate-tool.test.ts` (5,900 after place). Every action added so far has raised it with a dated line.
- `docs/technical/reference/tools.md` is generated (`scripts/docs/generate-tools.py`) from `agents/tools/registry/catalog.ts`, cross-checked against `platform-tests/unit/__snapshots__/tool-registry-catalogue.test.ts.snap`: change the catalogue line, the snapshot and the row together.
- Running the runtime's oxfmt config over `ui/` files rewrites them wholesale; `ui/` is checked by eslint only.
