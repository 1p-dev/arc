# Sessions and chat history

This page explains how [Conversations](https://docs.1p.dev/working/conversations/) works.

A conversation is not one object. It is a routing record, an append-only file, several caches derived from it, and a durable queue for anything that wants to speak into it. Knowing which is authoritative is most of what a developer needs here.

## Following one message

1. A browser calls `chat.send`, a channel adapter starts a turn, or a trusted caller hands input to `api.runtime.sessionInput.deliver`. All three name a session key.
2. The runtime resolves that key to a record in `sessions.db`, which names the transcript generation in use.
3. The turn appends entries to that transcript, a JSONL file, through the run's own session manager. The transcript is the only authority for conversational content.
4. Append-boundary hooks update the catalogue in `1p.db`, the paging index grows from the same appends, and a targeted `session.message` push carries the entry to the browsers watching that chat.
5. If the request stops fitting the model, compaction writes a checkpoint entry and the run resumes behind it.

## The session record and its key

`sessionKey` is the stable identity, shaped `agent:<agentId>:<rest>`, for example `agent:main:main` for an agent's main thread. URLs, RPC parameters and every index use it, and the chat route is the same string with colons replaced by slashes: `agent:main:abcd1234` opens at `/chat/agent/main/abcd1234`.

`sessionId` is not stable. It names one transcript generation, and a reset or a channel rotation mints a new one under the same key. Treating the two as interchangeable is the usual cause of a sidebar row that opens an empty chat.

The record lives in `sessions.db` under the state directory: SQLite in WAL mode, one shared file, the runtime process as the single writer, primary key `(agent_id, session_key)`. Beside that sit an indexed `updated_at`, the title-authority columns (`title`, `titleSource`, `titleUpdatedAt`) and the rest of the `SessionEntry` as a `data_json` blob, so a write serialises one small entry rather than the whole store. Access goes through the fail-open `SessionStore` facade in `runtime/src/config/sessions/session-store.ts`. Titles carry provenance (`user`, `auto`, `derived`, `system`, or null for legacy rows), and a machine writer may replace only an absent, `derived` or `system` title.

A record with no `playerOneSessionVersion` is a legacy chat, and since 0.3.267 it is upgraded to the current version where it is read: when the page opens it (`chat.activity`, `sessions.messages.open`, `chat.history`, `chat.history.page`) and when a turn starts (`upgradeLegacySessionVersion` in `runtime/src/sessions/legacy-session-version.ts`). Only the record changes. The entry in hand is stamped at once, so that read already runs at the current version, and `sessions.db` gets one locked point update off the response path, applied only while the stored record is the same generation and still unversioned. The transcript header is not rewritten and nothing is appended. The paging index then rebuilds the chat and derives the per-message usage ledger that a current chat carries.

## The transcript on disk

One generation is one file, `<stateDir>/agents/<agentId>/sessions/<sessionId>.jsonl`, resolved by `runtime/src/config/sessions/paths.ts`, which rejects any path escaping the agent's sessions directory. Archives sit beside it: a reset renames the old generation to `<name>.reset.<timestamp>` and a delete to `<name>.deleted.<timestamp>`, and the recovery procedure for both is in the shipped `heal-chat-history` skill.

The first line is a session header carrying `type`, `version`, the generation `id`, a timestamp, the working directory and, for conversations Player One created, `playerOneSessionVersion`. The session record's own `playerOneSessionVersion` is the authority, not the header: every history read passes the record's version to the paging index, which rebuilds a chat indexed at another version. Every later line is one entry, appended and never rewritten in place. Indexed entries expose `__playerOne { id, seq, ts, turnNo? }`, and a durable reference to a point in a chat is `(sessionKey, entryId, entryTs)`, carried in URLs as `at=<entryId>&att=<epoch-ms>`.

## Indexes, and what they may not decide

Everything derived lives in `1p.db` under the same state directory, and all of it can be rebuilt from the transcripts except the Trash proofs.

| Table | Purpose |
| --- | --- |
| `session_index` | The chat catalogue: title mirror, pins, unread count, archived flag, previews, message and token totals, project id. Drives the sidebar and every chat list. |
| `chat_history_index`, `chat_history_offsets` | Byte offsets per entry, so a page is read without parsing the whole file. |
| `trash_index` | Immutable snapshots of deleted chats. Not rebuildable. |
| `session_input_queue`, `session_input_receipts` | The durable input queue. |

`session_index` makes chats listable and filterable without touching a transcript. It never decides routing, and its title mirrors `sessions.db`. Rows arrive through four runtime hooks in `runtime/src/sessions/session-index-hooks.ts` (`session_start`, `before_message_write`, `session_end`, `llm_output`); existing chats are not backfilled at startup, and the rebuild is the manual one on Admin > Chat Index (`/admin/search`), which the gateway runs itself from `sessions.db` a page at a time (`session_index.reindex`, `runtime/src/gateway/session-index-rebuild.ts`) without reading a transcript. Reads are `session_index.list`, `.get` and `.search`. Beside it, `entry_aliases` maps an entry id rewritten by fork, delete or rewind onto its current identity.

Every row also carries its lineage: `rootSessionKey`, the depth under that root (0 for a chat a person or a schedule started, 1 for its helpers, and so on) and a derived `chatKind` (chat, helper, scheduled run, flow run, API chat), classified in SQL from the depth the row keeps so a later upsert cannot demote a helper. `sessions.patch` is the one choke point that stamps root and depth for every spawn path (team-chat threads, subagents, ACP, dashboard children), and a chunked sweep at boot backfills rows written before the columns existed, one cursor per store namespace. `session_team.get` answers one chat's team (its lead chain and active helpers, with each row's live-run fields) and `session_team.tree` every row under the root in depth order, capped; the sidebar cog's Chats axis compiles to a `kinds` filter on `session_index.list`, and `session_index.mark_all_read` narrows to the same kinds. A spawn carries the title and description the spawning agent gave the chat; the title goes through the title authority as source `auto`, so the auto-titler never replaces it and a rename still wins.

The auto-titler is the gateway's (`runtime/src/gateway/auto-title/`); the browser no longer titles chats. After a run's terminal frame, `scheduleAutoTitle` considers a web chat or a voice call's chat and titles it once it holds a real user turn, a real assistant reply and at least a hundred words, and only while its title is absent or machine-authored (`derived` or `system`). It reads only the transcript head, resolves models under the routing scope `auto-title` for the chat's own agent, and makes one direct completion through `completeSimpleText`: no agent session, tools, transcript row or websocket frame. At most two titles are in flight across the gateway, with three attempts per chat per process; a failure is a verbose log line, never a notice. `session.autoTitle.enabled` (default true) turns it off.

## Reading history

`chat.history`, `chat.history.page` and the HTTP route `/sessions/<sessionKey>/history` share one indexed reader, one sanitiser and one byte policy. The pager cursor is `{ sessionId, lineage, latestSeq, totalCount, rev }`. Lineage survives growth only when the whole prior prefix is proven unchanged; a shrink, rewrite or failed proof rotates it, telling the client to discard the pages it holds. A JSONL row over 128 KiB becomes a placeholder carrying `truncated: true` and `reason: "oversized"`, with tool identity preserved so it renders inside its tool panel.

The display projection is not the transcript: `chat.history` drops `details` and a non-assistant row's usage and cost, strips the inbound envelope and inline directive tags, and truncates long text, so where those matter, read the raw transcript instead. A typed system entry comes back as the user-role row it is stored as, with its `playerOneSystem` block and provenance intact, and the UI draws it as a notice. Live delivery is a targeted subscription, installed by `sessions.messages.open` with one bounded page and an activity snapshot; broad `sessions.subscribe` carries only lightweight `sessions.changed` metadata. `chat.fork`, `chat.deleteMessage` and `chat.rewind` rewrite a transcript, serialised in the session lane.

A typed system entry is stored as a `role: "user"` row with `internal_system` provenance, so a reader that went by role alone would file it as the operator's words. Each reader that files rows by speaker asks `isTypedSystemEntry` in `runtime/src/sessions/system-entry-reader.ts` first, which recognises an entry as stored, as the gateway surfaces it and as converted for the model, and treats a flow's message as conversation. An entry is never the operator's and never a turn: usage accounting counts it on neither side, and memory indexing, the session-memory hook, `session_digest` and a reminder's recent context keep only the types `SYSTEM_ENTRY_MEMORY_POLICY` marks as durable, labelled `System:<type>`. Other user rows are not always the operator either (a teammate's message, a harness over MCP, an app on the API, a flow), so `userSpeakerLabel` in `runtime/src/sessions/message-speaker.ts` names each speaker and `isOperatorMessage` is the one test for the operator's own words, which `sessions_history`, `chat_read`, the inbox and the readers above all use (0.3.274 and 0.3.275).

What the model reads is shaped from the transcript by fixed rules, the same live and on replay. When an agent sends to a teammate, the tool-result guard writes a copy of the send after its tool result, a user row whose `teamChat` record has direction `outgoing`, so the UI can draw the card. The model already has the send in its own tool call, so `sanitizeSessionHistory` (`runtime/src/agents/pi-embedded-runner/google.ts`), which attempt start and compaction both use, leaves every such copy out of the model's history; the transcript keeps it.

## Delivering input to a running turn

Anything that is not a person typing goes through `api.runtime.sessionInput.deliver`, in `runtime/src/agents/session-input/`: cron callbacks, job completions, teammate wake-ups and voice. The caller supplies a session key, a required idempotency key and either a user entry or a typed system entry.

The queue is FIFO by SQLite insertion order within each canonical session key, one item in flight per chat, at most two chats advancing at once. A claim holds a renewable 30-second lease, so a restart reclaims an abandoned item once it expires. Delivery is attempted three times; a terminal failure appends a `session-input-failed` notice and discards the item, so poison input cannot block the chat behind it.

Where the target already has a streaming run, delivery steers into it rather than queueing a fresh turn, and the item is consumed only once the run reports the message drained. Before any replay the service scans at most the last 1 MiB of the transcript for the idempotency key or client message id, closing the crash window where the write landed but the cleanup did not.

## Compaction

The default path is Player One-owned (`agents.defaults.compaction.mode: "safeguard"`); the mode `"default"` leaves compaction to the embedded agent.

The trigger is demand-driven rather than a percentage of the window: compaction fires when the request genuinely cannot be assembled, on a provider overflow rejection or when the output-allowance guard raises `output_allowance_exhausted`. An estimated early trigger exists only when `agents.defaults.compaction.triggerTokens` is set. The cut lands at a safe seam, because a pending compaction throws `PlayerOneCompactionSafeSeamPause` at the next pre-call boundary.

The compactor is a separate one-shot call on the same model candidate, with no base prompt, no tools and no skills, which is why content that has just overflowed a turn usually fits. Its instructions live under `runtime/assets/compaction/`. Its whole reply is one checkpoint under the contract headings, each factual line carrying an entry-id citation, serving as both the continuation checkpoint and the searchable history of the region. A refusal halves the input and the pieces are concatenated.

Two configuration keys are parsed and ignored: `agents.defaults.compaction.model`, because compaction stays on the active candidate, and `truncateAfterCompaction`, because truncation is permanently disabled. That is the guarantee to remember: compaction replaces older content in the model's working context, while the full transcript stays on disk and entry ids stay stable, so citations survive the boundary. Since August 2026 only compaction, delete and rewind change what the model sees.

Persistence is the embedded agent's native `type: "compaction"` entry, whose `summary` holds the checkpoint and whose `details` hold the operation id and covered range. Lifecycle is separate and durable: one typed status entry per edge, `rollupKey: "compaction:status"`, states `requested`, `running`, `completed`, `cancelled`, `failed` and `skipped`. `requested` carries `requestSource` (`user` or `auto`; the `agent` slot is reserved and unfilled, since an agent has no request path), `requestedBy` and `requestedAt`, and a request with no terminal edge is a compaction in progress, so a client that loads mid-compaction renders the right phase from persisted entries alone. `runtime/src/agents/compaction-service.ts` is the one owner: every source writes the same sequence through it, the edge is on disk before it is announced, the in-flight latch is taken at request time, a second `/compact` is refused while one runs, and boot reconciliation closes an episode a restart interrupted. `/compact` answers nothing on success; the result entry tells the model the conversation was compacted, to continue where it left off, and which tools are still loaded. The UI folds an episode's entries onto one card keyed on the request entry (requested, the working bar, then the saved-token badge that opens the report), the progress line stands down while it runs, and the composer's stop control is disabled and titled "Compacting", because stop does not cancel a compaction. The boundary is the `Context compacted` divider: collapsed it shows the estimated saving, expanded it adds the older prefix, its replacement and the summary, fetched lazily through `chat.reports.list` and comparing only the replaced prefix with its checkpoint. `/compact` and `/context` are the operator commands.

## Hiding, Trash and deletion

Hiding and deleting are different operations on different stores. **Hide from sidebar** sets `isArchived` through `session_index.archive`: the chat still opens, search still returns it, and the chat menu then offers **Unhide**.

**Delete** moves the chat to Trash (`/trash`) with `trash.move`. The linked child tree moves as one, an immutable snapshot of the generation goes into `trash_index`, and both the runtime row and the transcript files are kept. Catalogue queries hide only the generation the snapshot names, so an older marker cannot hide a newer chat reusing the key. `trash.restore` repoints the captured generations; `trash.purge` proves every one is gone before removing the record. Mutating a catalogue row instead is refused: `session_index.delete` returns `verified_trash_move_required`.

## What is not possible today

There is no chat export. No RPC, page or download produces a conversation as a file, so the JSONL transcript is the only portable form and reading it needs filesystem access to the installation.

One caveat applies to accounting work: a thread has no single token size, because tokeniser families differ by roughly a third for the same text, and the context gauge lags by a turn.

## Related

- [Runtime overview](README.md)
- [Protocol and connection](protocol.md)
- [Prompt assembly and instruction scopes](prompt-assembly.md)
- [Configuration](configuration.md)
- [Projects](../subsystems/projects.md)
- [Models, providers and routing](../subsystems/models.md)
- [Fold, full-text search and context search](../memory/search.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- Customer page: [Conversations](https://docs.1p.dev/working/conversations/)
