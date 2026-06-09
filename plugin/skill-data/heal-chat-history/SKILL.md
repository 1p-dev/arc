---
name: heal-chat-history
description: "How a chat session and its transcript are stored on disk, what indexes track them, what each lifecycle event (reset, archive, rotate) does to that state, and where the runtime keeps in-memory copies that diverge from disk. Load when the operator reports a transcript-level fault — history missing, stuck loading, new messages vanishing, two URLs showing the same chat, etc. — so you can reason about which surface is wrong and fix it. Includes a short common-problems table at the bottom."
color: emerald
emoji: "🧷"
vibe: A chat is four surfaces — JSONL on disk, SQLite index, file-based index, runtime binding cache. When they disagree, the user sees the disagreement. Make them agree.
metadata:
  openclaw:
    emoji: "🧷"
    always: false
tier: core
tags: [heal, session, transcript, jsonl, session-index, recovery, knowledge]
disable-model-invocation: true
---

# Chat history — what it actually is

A "chat" in this system is a session whose state lives across **four surfaces**. The user sees a chat as broken when any two of them disagree. Some "missing history" reports are display faults, not transcript faults: sidebar recents come from `session_index.list`, while search comes from the search-indexer DB and transcript content comes from JSONLs.

## The four surfaces

1. **Transcript file (JSONL)** — the source of truth for *content*. One line per session event (header, message, model change, thinking, tool call, custom). Path: `$OPENCLAW_STATE_DIR/agents/<agentId>/sessions/<sessionId>.jsonl`. The first line is a `type: "session"` header containing `id: <sessionId>` and `timestamp` (the original creation time). Lines after that link by `parentId`, forming a single chain through the conversation.

2. **SQLite session index** — `session_index` table in `$HOME/.openclaw/jobs/orchestration.db`. Row per session, keyed by **sessionKey** (the URL-facing identifier, form `agent:<agentId>:<scope>:<urlUUID>`). Holds metadata: `sessionId` (the JSONL filename UUID), `title`, `messageCount`, `createdAt`, `updatedAt`, `deletedAt`. This populates sidebar recents, pinned chats, admin lists, and other metadata views. Search has its own DB and must be checked separately.

3. **File-based session index** — `sessions.json` at `$OPENCLAW_STATE_DIR/agents/<agentId>/sessions/sessions.json`. JSON object keyed by sessionKey. Each entry holds `sessionId`, `updatedAt`, `skillsSnapshot`, and accumulated session telemetry. The gateway reads this when resolving a sessionKey to its transcript. The two indexes (SQLite and JSON) must agree on `sessionId`.

   Entries may also carry a `sessionFile` field (an absolute path to the JSONL — redundant with `sessionId` but stored independently). The `oc_sessions_repoint` tool drops this field whenever it touches an entry. New writes still set it for now; a follow-up patch will stop writing it entirely. If you see an entry where `sessionFile !== path.join(<sessions-dir>, sessionId + ".jsonl")`, that's the classic "messages appear then vanish on refresh" bug — `oc_sessions_repoint({ key, sessionId })` (same sessionId is intentional) cleans it up as a side effect.

4. **In-process binding cache** — the gateway holds a bounded LRU map (max 1024 entries) of resolved transcript paths → sessionKeys, populated lazily. **SIGUSR1 reload does not invalidate it.** Three temporary recovery tools cover the operational gaps (toolset `temp-session-recovery-74`):

   - `oc_sessions_reload` — clear the cache without restarting the gateway. Returns the post-clear status.
   - `oc_sessions_repoint` — clears the cache as part of an atomic sessionId swap (preferred when you also need to repoint).
   - `oc_sessions_cache_status` — inspect size / hits / misses / evictions / hit rate without grepping logs. Use to spot a cache that's running hot or rolling its cap.

   Each tool wraps the matching gateway RPC (`sessions.reload` / `sessions.repoint` / `sessions.cache_status`). Load the toolset once at the start of a heal session: `tools_load({ toolsets: ["temp-session-recovery-74"] })` — loading auto-continues and the next turn fires with the schemas attached.

   A full in-process restart still works as a fallback but is no longer the only option. If on-disk indexes are correct but the cache holds an old path, new writes go to the cached path while reads come from disk — symptom is "messages appear then vanish on refresh".

## Display surfaces

The four surfaces above answer "does this chat exist and where is its transcript?". Display bugs need one extra distinction:

- **Sidebar recents** call `session_index.list`, usually with a limit. Hidden/system sessions must be filtered before the limit is applied, otherwise a page can be filled by `passthrough`, `:flowdown:`, `:cron:`, or `:subagent:` rows and the operator sees only a few real chats.
- **Search** reads the search-indexer DB, rebuilt from JSONLs and platform documents. Search can correctly show hundreds of chats while sidebar recents are empty because the sidebar window was consumed by hidden rows.
- **Agent detail / admin lists** may order by `updatedAt`; sidebar recents should prefer `lastTextAt`. A repair that stamps old rows with "now" breaks recency without losing any transcript.

If disk + search show the chats but sidebar recents do not, do not run transcript recovery first. Check the `session_index.list` filter/window and the hidden-row mix in `session_index`.

## Identifiers — sessionKey vs sessionId

- **sessionKey** — `agent:<agentId>:<scope>:<urlUUID>`. URL-stable. The user's bookmark / address-bar UUID is the `urlUUID` segment. This identifier never changes for the lifetime of the URL.
- **sessionId** — the JSONL filename UUID. Independent of sessionKey. When a session is reset/rotated, sessionKey stays the same but sessionId changes to point at a fresh JSONL. This is the architectural choice that makes a reset look like data loss to the user — the URL silently re-targets.

The header *inside* a JSONL has its own `id` field equal to the sessionId at the time of creation. After a rename (e.g. recovering an archive) the filename and the header `id` will match again only if you restore the file at its original name.

## Lifecycle events that mutate state

- **Reset** — triggered by a user typing `/reset` or `/new` at the start of a message, or by channel auto-rotation. The current JSONL is renamed to `<sessionId>.jsonl.reset.<ISO-timestamp>` (archived, not deleted). A new `<newSessionId>.jsonl` is created. Both indexes (SQLite + sessions.json) are updated to point sessionKey at newSessionId. The binding cache in the gateway is repopulated at this point.

- **Delete** — `<sessionId>.jsonl.deleted.<timestamp>`. Index entries get a `deletedAt` marker. UI hides the session.

- **Rotate** — used by some channel paths when the session-store file itself exceeds a size threshold. Same archive convention.

- **Auto-compact / truncate** — rewrites the JSONL in place, preserving the unsummarised tail and re-parenting orphaned entries. The filename does not change. If this fails mid-write you can end up with a truncated JSONL and a stale index.

## Invariants

Hold true when a session is healthy. Each broken invariant maps to a class of fault.

- The JSONL referenced by `sessions.json[<sessionKey>].sessionId` exists on disk at the expected path.
- `session_index.sessionId` and `sessions.json[<sessionKey>].sessionId` are equal.
- The header `id` field inside the JSONL equals the filename UUID.
- `session_index.messageCount` is the count the runtime computed last time it loaded the JSONL (cosmetic — stale after manual file swaps, refreshed on next load).
- SessionId-only repairs preserve `updatedAt` and `lastTextAt`; old chats must not jump to the top of recents just because an index row was repaired.
- The binding cache in the running gateway is consistent with `sessions.json` (only checkable by restart, since the cache is not externally inspectable).

## The reset swap — surfaces agree, chat still blank (the model-switch trap)

There is one fault the four invariants above do NOT catch, because nothing
disagrees. A **reset** does not just re-point an index — it archives the live
transcript to `<oldSessionId>.jsonl.reset.<ts>` and creates a **fresh empty
stub** that the sessionKey now legitimately owns. sessions.json, session_index,
and the binding cache all agree on the stub. `scan-session-divergence.mjs`
(Class 1-4) and `oc_session_index_repair` report **green**. The chat opens, and
it is blank — because the real conversation is sitting in the archive next to
it, not lost but detached.

**A `/model` switch is enough to trigger this.** The operator types `/model X`
(or the UI sends it), a reset fires, and the chat they were in goes blank. Other
triggers: `/reset`, `/new`, channel auto-rotation. The signature of a reset
stub:

- The live JSONL is tiny (a few hundred bytes to ~3 KB).
- Its root entry is a gateway-injected directive ack — text `Model set to ...`
  or `Model reset to default ...`, `parentId:null`, `model:"gateway-injected"`.
- The session header `cwd` is **`/app`** (the gateway process dir) rather than
  the agent workspace (`.../workspaces/<agent>`). A real run cds into the
  workspace; the directive-only reset path does not. `cwd:"/app"` is the
  fastest visual tell.
- A sibling `<otherId>.jsonl.reset.<ts>` archive exists whose timestamp is the
  same instant as the stub's `createdAt` (the reset archived, then created the
  stub a beat later).

**Detect them in one call** with `oc_sessions_find_reset_stubs` (in the
`temp-session-recovery-74` toolset):

```
oc_sessions_find_reset_stubs({ agentId: "main", sessionKeyPrefix: "agent:main:aa:" })
```

It pairs each blank stub with the archive made at the same instant and returns
ready-to-apply `restore_from_archive` proposals `{ key, archive, sessionId }`
(sessionId is the archive's header id, not the stub's). It is read-only.

**Restore** each proposal — after reading the archive header / a few turns to
confirm it is the right conversation:

```
oc_sessions_restore_from_archive({ key, archive, sessionId })
```

This renames the archive back into place and repoints the sessionKey at it; the
empty stub is left orphaned (harmless). Do NOT run `oc_session_index_repair`
expecting it to find these — it only fixes empty/missing `sessionId`, and a
reset stub has a perfectly valid one.

## Recovery is restoring agreement

Pure index/cache faults never destroy data — JSONLs are append-only and reset/delete operations rename rather than truncate. Recovery is making the surfaces agree again. The general shape:

1. **Identify** which surface is wrong. Read the JSONL header, both indexes, list any `.reset.<ts>` archives matching the session's `createdAt` timestamp.
2. **Decide** which version of `sessionId` should win. The archive-on-disk JSONL with matching `createdAt` is usually the truth. The fresh stub is usually the wrong-but-current pointer.
3. **If the correct JSONL is an archive** (`.reset.<ts>` / `.deleted.<ts>`), rename it back to its live name first so `oc_sessions_repoint` can find it. Move any current stub aside (rename to `.post-reset-stub`, do not delete).
4. **Call `oc_sessions_repoint`** — the atomic recovery tool. Updates `sessions.json`, drops the redundant `sessionFile` field, clears the in-process binding cache, and broadcasts `sessions.changed` so the UI re-renders. Replaces the SQL-edit + JSON-edit + pkill ritual the old procedure documented.

   ```
   oc_sessions_repoint({
     key: "<sessionKey>",
     sessionId: "<file-uuid-of-correct-jsonl-without-extension>"
   })
   ```

   On success: the response includes the previous and new `sessionId`, and `sessions.changed` fires. No gateway restart. No SIGUSR1. No WebSocket drop.

   If the operator has *just* renamed an archive into place and the FS hasn't settled, pass `skipExistenceCheck: true` to bypass the safety check that confirms the target JSONL exists.

5. **Verify** by hard-refreshing the chat in the operator's browser and checking that the live JSONL is the one with the history. Run `debug/scan-session-divergence.mjs` to confirm the sessionKey has dropped out of the divergence report.

## Session-index-only repair

Use `oc_session_index_repair` when `session_index.sessionId` is empty but `sessions.json[<sessionKey>].sessionId` is non-empty and the referenced JSONL exists. This is an index projection repair, not transcript recovery.

Load the recovery toolset once:

```
tools_load({ toolsets: ["temp-session-recovery-74"] })
```

Dry-run first, scoped as tightly as the symptom allows:

```
oc_session_index_repair({
  agentId: "main",
  sessionKeyPrefix: "agent:main:aa:",
  apply: false,
  maxFixes: 200
})
```

Apply only after the proposals point at existing JSONLs:

```
oc_session_index_repair({
  agentId: "main",
  sessionKeyPrefix: "agent:main:aa:",
  apply: true,
  maxFixes: 200
})
```

Tool contract: it reads `sessions.json` and `session_index`, updates only `session_index.sessionId` on existing rows, and never touches `sessions.json` or JSONLs. It aborts if the session store appears empty, which usually means the process resolved the wrong state dir. On k8s, the live transcript root is commonly `$OPENCLAW_STATE_DIR` such as `/data/state`, while the plugin DB remains under `$HOME/.openclaw/jobs`.

## Common problems → solution path

Each row is: the symptom the operator reports → which invariant is broken → what to do.

| Symptom | Broken invariant | Solution path |
| --- | --- | --- |
| "I can't see my chat", "history disappeared" | A reset happened; sessionKey now points at a stub. The history is in a `<oldSessionId>.jsonl.reset.<ts>` archive whose timestamp matches the session's original `createdAt`. | Move the current stub aside (rename to `.post-reset-stub`, do not delete). Rename the archive back to its live name. Call `oc_sessions_repoint({ key, sessionId: <restored-filename-uuid> })`. Ask the operator to hard-refresh. |
| "Stuck loading", spinner doesn't resolve | The indexes disagree on `sessionId`, OR `sessionId` is empty in one of them, OR the JSONL the index points at doesn't exist on disk. | Pick the correct sessionId by inspecting which JSONL has the matching `createdAt` in its header. Call `oc_sessions_repoint({ key, sessionId: <correct-sessionId> })`. The tool clears the binding cache atomically; no restart needed. |
| "Messages appear, then vanish on refresh" | On-disk surfaces are correct, but the in-process binding cache is stale — writes land at the cached path, reads come from the disk path. | Call `oc_sessions_reload({})` to clear the binding cache without restarting the gateway. (SIGUSR1 still doesn't clear the cache; this tool is what does.) |
| "My new messages went into the wrong chat" | A reset created a new JSONL but the operator kept typing in the old URL; the cached binding routed writes correctly but the JSONL the operator is reading is the archived one. | Same as row 1 — promote the active JSONL into the URL's sessionId via `oc_sessions_repoint`, archive what isn't wanted. |
| Two URLs show the same conversation | sessions.json has duplicate `sessionId` values for different sessionKeys. | Decide which sessionKey owns the JSONL. `oc_sessions_repoint({ key: <other-key>, sessionId: <different-sessionId> })` — point the other one at an empty stub, or mark `deletedAt`. Never leave two sessionKeys writing to the same JSONL — interleaved writes corrupt the parent chain. |
| "My title is right but the chat is empty" | Indexes have correct metadata, but the JSONL is empty or truncated (e.g. compaction failed mid-write). | The transcript itself is gone or unreadable. Look in `.reset.<ts>` and `.deleted.<ts>` archives whose `createdAt` matches. If none, the conversation is genuinely lost — tell the operator. |
| "Chat opens but only shows model-switch lines / went blank after I changed model" | **Reset swap.** A `/model` switch (or `/reset` / `/new` / auto-rotation) reset the session: the real transcript was archived to `<id>.jsonl.reset.<ts>` and an empty stub (`cwd:/app`, root `Model set to ...`) took its place under the same URL. All four surfaces agree on the stub, so the divergence scan is green. | Run `oc_sessions_find_reset_stubs` to pair the stub with its archive, then `oc_sessions_restore_from_archive({ key, archive, sessionId })`. See "The reset swap" section above. |
| "Search shows my chats but the sidebar only shows a few" | Sidebar recents are a limited `session_index.list` window, and hidden/system rows are being filtered after the limit or not filtered at all. | Check `session_index` row mix by agent/sessionKey. Filter `passthrough`, `:flowdown:`, `:cron:`, and `:subagent:` before the limit. This is a sidebar/index projection fix, not a transcript recovery. |

## Guardrails (worth keeping in mind even if obvious)

- **Never edit `sessions.json` or `session_index` by hand.** Raw JSON or SQL bulk edits race the gateway's live writes and silently corrupt unrelated active sessions. Use the atomic tools instead:
  - `oc_sessions_repoint({ key, sessionId })` — to swap a sessionKey at a different transcript file (and drop any stale `sessionFile` field as a side effect).
  - `oc_sessions_delete({ key })` — to mark a sessionKey deleted across both stores. Pass `deleteTranscript: true` only if you also want to archive the JSONL on disk (rare).
  - `oc_sessions_reload({})` — to clear the binding cache without restarting.
  Load them once via `tools_load({ toolsets: ["temp-session-recovery-74"] })` — loading auto-continues and the schemas attach for the rest of the session.
- **Never edit a JSONL while a session is actively being written to.** Interleaved writes from the gateway will lose messages. If the operator is actively chatting, ask them to stop, OR fix the session that is *not* being used.
- **Never delete a stub or an archive during recovery.** Rename it aside. You may need to revert.
- **Don't try to merge two JSONLs by hand.** The `parentId` chain has to stay consistent; a manual splice usually produces a hidden break that the runtime silently tolerates until weeks later.
- **`messageCount` is cosmetic until the runtime re-counts on load.** Don't chase it after a recovery — confirm via the actual rendered chat.

## Bulk Class 2 cleanup (sidebar tidy)

When `debug/scan-session-divergence.mjs` reports a long list of Class 2 entries (sessions.json points at missing JSONL) and the operator wants them out of the sidebar, the safe loop is:

```
for each class2 entry:
  oc_sessions_delete({ key: "<sessionKey>" })
```

Sequential calls only. Do not parallelise; the gateway serialises session-store writes and parallel calls will time out. Pause briefly every ten or so calls and report progress to the operator in plain English ("Tidied 10 so far, N to go.").

The transcript JSONL on disk is left in place (no `deleteTranscript: true`) so the operation is reversible: the operator can restore an entry later by reading the matching JSONL header and calling `oc_sessions_repoint` to wire it back up.

Do not treat every Class 2 row as a user chat. `:flowdown:`, `:cron:`, `:subagent:`, and `passthrough` rows are often system execution traces or helper sessions. Filter user-facing scopes first; only tidy rows the operator actually wants hidden.
