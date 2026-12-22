# One origin per message: the stamp both turn rules read

> **Superseded in part on 24 Nov 2026 (PR #208, the inside rule).** Two lines below are no longer true. The devices are no longer open to `hook`, `cron` and `api`: `originReachesOperatorDevices` is gone, and every device surface asks the inside rule (`insideTurnDrives`). A helper row with neither field no longer reads as `operator`: it has no origin, which is outside (`originOfSessionRow`). `isTurnFromInside` is now `turnOriginIsOperator`, never for reach. See `docs/technical/runtime/sessions.md` ("The inside rule") and an internal note. The rest is kept as the record of 13 Nov.

**Date:** 2026-11-13. Plan: an internal plan, decision `decisions/2026-nov/07-agents.md`, task `tasks/session-one-origin-stamp.md` (4.0.25).

## What it is

- **Vocabulary** (`sessions/message-origin.ts`): `operator`, `contact`, `hook`, `cron`, `api`, `remote`. Inside means `operator` only (`isInsideOrigin`). The devices are open to `operator`, `hook`, `cron` and `api` (`originReachesOperatorDevices`), as before the stamp. `resolveEntryOrigin` maps a door's facts to an origin; `resolveTurnOrigin` decides a turn's.
- **Where it rides:** `InputProvenance.origin`. `stampInputProvenanceOrigin` adds it only when absent, so nothing later rewrites it. Hooks and cron have no provenance; they pass `messageOrigin` on the run (`gateway/server/hooks.ts`, `cron/isolated-agent/run.ts`), which the stored last turn keeps.
- **Read once per run:** `runEmbeddedPiAgent` calls `readTurnOrigin` (`agents/turn-origin.ts`), stamps the run's own provenance, and holds the answer under the run id (`holdRunTurnOrigin`, write-once, released when the run ends). Tools read it with `readRunTurnOrigin(runId)`; an unknown run is outside. `isTurnFromInside(runId)` (pins, compaction, the empty-decision tool filter) and `resolveOperatorDeviceDenial` (exec on a node, `nodes`, the browser, the Sidekick lines, the exec lead chat) both read that one answer.
- **For good:** a helper row records `messageOrigin` (not `origin`, which is the row's delivery context) with its parentage, write-once in `sessions.patch`; a job records `origin` (column added, `COALESCE` keeps the first). A non-operator row or job origin wins over any later message's (`resolveTurnOrigin`). Rows and jobs an older build marked with `operatorDeviceDenial` read as `remote` (hosted-chat) or `contact` (`sessions/session-origin.ts`, `jobs/store/job-origin.ts`).
- **Hops that carry it:** spawn (row and first task), ACP spawn (row), announce back (`noticeOriginForSession` of the child), steer (`controllerInputProvenance` from the caller's run), teammate send and start (descriptor and new row), job create, and the runtime's own notices (orphan recovery, resume, nudge, cancel, coordinator wake, silent-exit reminder), which carry the target session's own origin (a cron session's is `cron`).
- **Defaults:** a message from another session with no origin is outside (kept from the filing lane). A store that will not read is outside. A helper row with neither field reads as `operator` (the rows older builds started from the operator's turns). A system entry (timer, notice) in a root chat is the operator's unless it lands in a stranger's channel or phone chat (`systemEntryOrigin`, keeping the 2026-11-10 ruling for root chats).

## Behaviour changes

- A turn another instance started (`remote`) is now refused the devices.
- A share chat's send advances its chain for any turn from outside (a contact, another instance, no origin), where it used to read the owner flag.
- A device question asked with no run (the Sidekick announcements) is answered from the session row's origin.

## Gotchas

- `SessionEntry` already has `origin` (where the chat delivers). A second `origin` on the row broke the type of every delivery reader; the row field is `messageOrigin`.
- Plugin runtime `post`, `send` and `spawn` have no run id: they carry the sending session's own origin.
- A test that builds tools for a turn must hold the turn's origin under the run id it passes (`holdRunTurnOrigin(runId, readTurnOrigin({...}))`) and reset with `resetRunTurnOriginsForTest`; a tool built with no run id asks the session question instead.

Related: an internal note.
