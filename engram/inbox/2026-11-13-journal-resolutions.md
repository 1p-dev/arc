---
date: 2026-11-13
topic: Arc journal at different resolutions - kind, scale, urgency, minScale and minUrgency reads, the arc id, system-written task events, a 100,000-entry cap
---

# The journal at different resolutions (v4.0.25)

Frank (2026-11-13): "it should just be a tool change and a couple of skill updates". Decisions are in an internal plan (entries dated 2026-11-13) and `sections/04-the-journal-and-the-api.md`.

- **Fields.** `kind` status or event, `scale` step, task, milestone or goal, `urgency` routine, notable, major or emergency (`journal/fields.ts`). All three are required on an agent write, with `status` and `note`: Frank's 2026-11-10 ruling is that a session gets an error if it leaves a field out, so there is no default. An event's note is one plain line of at most 300 characters. The journal tool and `journal.append` take them; a write that names `minScale`, `minUrgency` or `arc` is refused by name, as are read-only filters on a write.
- **Reads.** `kind`, `minScale` and `minUrgency` (that value and everything above it, so `goal` is the board view and `step` shows all) and `arc`, with the existing filters. They are checked on the rows another index yields (`query-plan.ts`), except `arc`, which has an index of its own (`idx_journal_entries_arc`, partial). Scope rules are untouched: an event is read by exactly the scopes any entry is.
- **Schema 3** (`player-one-db/journal-schema.ts`): `kind`, `scale`, `urgency` with DEFAULTs (status, task, routine) so older rows read as they were, and `arc`. Plain text enums with CHECKs, so an API filters on them.
- **The arc.** There is no arc identifier elsewhere in the runtime. An entry's `arc` is the session at the top of the writer's tree (`rootKey`), stamped only when the writer is in a team (`identity.ts`). The tool shows it on every entry that has one.
- **System-written task events** (`journal/lifecycle-events.ts`, called from `persistGatewaySessionLifecycleEvent`): for a session `teammate` start placed (own `arcTeam` and a `role` on its row), a run's start, clean end, yield (handed off), stop, timeout or error writes an `event` at scale `task`: routine, notable for stuck (a timeout, an unnamed abort, an error). Other aborts (superseded, connection lost, disk safeguard, engram safety, voice call ended) write nothing. The main chat never writes one, so it still shows no heartbeat. It is one event per run, not per task: a worker that gets many messages writes many. A failure is logged and never reaches the run. `status` on these rows is the nearest of the five (active, completed, waiting, blocked, failed), so a `status` read also returns them; `kind: "status"` leaves them out.
- **Cap.** `JOURNAL_MAX_ENTRIES` is 100,000 (was 50,000).
- **Skills.** `arc-common` names the required fields and the read filters; `arc-manager` has managers journal events with a scale and urgency and read at the right resolution (`minScale: "milestone"`, `minUrgency: "major"`), and says the main chat keeps no heartbeat; `arc-ombudsman` reads `minUrgency: "major"`.
- **Gotcha.** Every existing caller that wrote `status` and `note` only now gets `kind is required`. The skills that taught the old write (`arc-common`) are updated; an agent running on an old pinned copy of one will be refused once and read the error.
