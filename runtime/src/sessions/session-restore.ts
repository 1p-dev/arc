/**
 * The sanctioned session-restore seam: put a transcript back, and make the
 * chat that owns it real in every authority at once.
 *
 * Three stores own one chat, and until now only the recovery tools knew how to
 * write all three in the right order: the transcript JSONL under the canon
 * agents dir, the runtime row in `sessions.db` through `SessionStore`, and the
 * catalogue row plus Project membership in `1p.db`. `oc_sessions_adopt` did
 * it by driving the gateway over the loopback and guessing the row's fields
 * back out of `sessions.list`, which is why the Backups workbench could never
 * offer chat import: there was no restore an applier could call.
 *
 * This is that function. It is deliberately transport-free (no gateway, no
 * RPC) so the backup applier and the recovery tool can share one owner of
 * "put a transcript back", and it returns an undo closure so a failed import
 * rolls the chat back out again.
 *
 * Invariants it keeps, from the chat-history recovery rules:
 *   - the transcript header's `id` always equals the file's generation id;
 *   - a generation is never written over an existing transcript file (a taken
 *     slot mints a fresh id instead, so no live chat can be clobbered);
 *   - the runtime row is deleted on undo only while it still holds the
 *     generation we wrote, so a chat that moved on afterwards is left alone.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, statSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { sessionIndexSetProjectIdsAsync } from "../chat-catalog/session-index.js";
import { deleteChats, importChats } from "../chat-catalog/store.js";
import type { ChatImportEntry } from "../chat-catalog/types.js";
import { loadConfig } from "../config/config.js";
import { resolveSessionTranscriptPath, resolveStorePath, SAFE_SESSION_ID_RE } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import type { SessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { dropPictureOfReplacedChat } from "../sidebar/chat-picture.js";
import { refreshLastReply } from "../sidebar/last-reply-store.js";
import {
  createTranscriptParticipationCollector,
  type OperatorTurnAttribution,
} from "../sidebar/operator-participation-backfill.js";
import { recordRestoredOperatorParticipation } from "../sidebar/operator-participation.js";
import { projectSessionLineage, stampEntryLineage } from "./session-lineage-stamp.js";
import { leadKeyOf, type SessionLineage } from "./session-lineage.js";
import { createTranscriptReadStream } from "./transcript-file.js";

export type ChatTranscriptCopyResult = {
  /** Generation id the restored file actually carries. */
  sessionId: string;
  transcriptPath: string;
  entryLines: number;
};

/**
 * The other chats a restored chat is linked to, every key already the one it
 * has on THIS instance. The caller maps them; this function only writes them.
 */
export type RestoreChatLineage = {
  /** The session this chat reports to now, where a move put it. */
  reportsTo?: string | null;
  /** The lead that spawned this chat. */
  spawnedBy?: string | null;
  /** The lead a dashboard-created child records. */
  parentSessionKey?: string | null;
  /** The top of the tree, when the caller knows it; derived from the lead otherwise. */
  rootSessionKey?: string | null;
  /** The chats this one spawned. */
  childSessionKeys?: readonly string[];
};

/** The row fields that name another chat, written only from `lineage`. */
const LINEAGE_ENTRY_KEYS = [
  "reportsTo",
  "spawnedBy",
  "parentSessionKey",
  "rootSessionKey",
  "childSessionKeys",
] as const;

export type RestoreChatSessionInput = {
  agentId: string;
  sessionKey: string;
  /** Generation id from the archive. Kept when its file slot is free. */
  sessionId: string;
  sourceTranscriptPath: string;
  /** Portable runtime fields. Paths, accounts, harness identity and other chats' keys never appear here. */
  runtime?: Partial<SessionEntry>;
  /** Links to other chats, already mapped. Absent or empty: a root chat with no children. */
  lineage?: RestoreChatLineage;
  /** Catalogue row, minus the identity fields this function owns. */
  catalogue?: Partial<Omit<ChatImportEntry, "sessionKey" | "sessionId" | "agentId">>;
  projectId: string;
  title?: string | null;
  titleSource?: "user" | "auto" | "derived" | "system";
  /** Working directory stamped into the restored header. */
  cwd?: string;
  /** Parent session key for the header, already mapped to a target key. Defaults to the lead in `lineage`. */
  parentSession?: string | null;
  /** Rewrite each transcript line (used to remap attachment workspace ids). */
  transformLine?: (line: string) => string;
  /** Override the session store path. Tests and non-default stores only. */
  storePath?: string;
  /**
   * Derive and record `session_operator_last` from the streamed transcript (default true).
   * Full restores whose `instance` part already carries `session_operator_last` pass false
   * so the dump remains authoritative without duplicating or misattributing rows.
   */
  recordOperatorParticipation?: boolean;
  /** Acting user id on this Arc for selective imports, when known. */
  operatorActor?: string;
  /** True when invoked as part of a full-instance restore rather than a chosen-chat import. */
  isFullRestore?: boolean;
};

export type RestoreChatSessionResult = {
  sessionKey: string;
  /** The generation actually written, which differs from the input when minted. */
  sessionId: string;
  transcriptPath: string;
  entryLines: number;
  /** True when the archive's generation id was already taken here. */
  mintedNewSessionId: boolean;
  undo: () => Promise<void>;
};

export type AdoptChatSessionInput = {
  agentId: string;
  sessionKey: string;
  /** Generation id of the transcript already on disk. Never minted or overwritten. */
  sessionId: string;
  /** Path to the existing transcript JSONL; defaults to `resolveSessionTranscriptPath(sessionId, agentId)`. */
  transcriptPath?: string;
  /** Skip checking that `transcriptPath` exists as a regular file on disk. */
  skipExistenceCheck?: boolean;
  /** Runtime fields merged onto the adopted row when `buildRuntimeEntry` is not provided. */
  runtime?: Partial<SessionEntry>;
  /**
   * Optional custom builder for the persisted `SessionEntry`, given the locked
   * `existing` row after generation-conflict refusal has passed.
   */
  buildRuntimeEntry?: (existing: SessionEntry | undefined, now: number) => SessionEntry;
  /** Explicit lineage override. When omitted, any existing row lineage is kept and stamped. */
  lineage?: RestoreChatLineage;
  /** Catalogue row fields, minus the identity fields this function owns. */
  catalogue?: Partial<Omit<ChatImportEntry, "sessionKey" | "sessionId" | "agentId">>;
  projectId: string;
  title?: string | null;
  titleSource?: "user" | "auto" | "derived" | "system";
  /** Message count reported in `emitSessionIndexUpdated`. */
  messageCount?: number;
  /** Override the session store path. Tests and non-default stores only. */
  storePath?: string;
};

export type AdoptChatSessionResult = {
  sessionKey: string;
  sessionId: string;
  transcriptPath: string;
  created: boolean;
  previousSessionId?: string;
  previousParentKey?: string;
  entry: SessionEntry;
  lineage: SessionLineage | null;
  undo: () => Promise<void>;
};

export function sessionStorePathForAgent(agentId: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId });
}

/**
 * Copy a transcript to `targetPath`, rewriting only its header line.
 *
 * Streamed line by line: a transcript can be hundreds of megabytes, and no
 * caller may materialise one. Every line below the header is passed through
 * byte for byte unless `transformLine` rewrites it.
 */
export async function copyTranscriptWithHeader(params: {
  sourcePath: string;
  targetPath: string;
  sessionId: string;
  cwd?: string;
  parentSession?: string | null;
  transformLine?: (line: string) => string;
  /** Called once for each non-header entry line written to `targetPath`. */
  onEntryLine?: (line: string) => void;
}): Promise<number> {
  await mkdir(dirname(params.targetPath), { recursive: true });
  // A new transcript: never written through, or over, anything already at the path (#169). Opened before the
  // stream, so a refusal rejects here instead of reaching the stream as an error event nobody listens for yet.
  const outputHandle = await open(params.targetPath, "wx", 0o600);
  let input: ReturnType<typeof createTranscriptReadStream>;
  try {
    input = createTranscriptReadStream(params.sourcePath, { encoding: "utf-8" });
  } catch (error) {
    await outputHandle.close();
    await rm(params.targetPath, { force: true });
    throw error;
  }
  const output = outputHandle.createWriteStream({ encoding: "utf-8" });
  const reader = createInterface({ input, crlfDelay: Infinity });

  let headerSeen = false;
  let lines = 0;
  const write = async (text: string): Promise<void> => {
    if (!output.write(text)) {
      await once(output, "drain");
    }
  };

  try {
    for await (const line of reader) {
      if (!line.trim()) {
        continue;
      }
      if (!headerSeen) {
        headerSeen = true;
        await write(`${JSON.stringify(rewriteHeaderLine(line, params))}\n`);
        continue;
      }
      lines += 1;
      const outLine = params.transformLine ? params.transformLine(line) : line;
      params.onEntryLine?.(outLine);
      await write(`${outLine}\n`);
    }
  } finally {
    reader.close();
    output.end();
    await once(output, "close");
  }

  if (!headerSeen) {
    throw new Error("transcript has no session header line");
  }
  return lines;
}

function rewriteHeaderLine(
  line: string,
  params: { sessionId: string; cwd?: string; parentSession?: string | null },
): SessionTranscriptHeader {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error("transcript header line is not JSON");
  }
  if (parsed.type !== "session") {
    throw new Error(`transcript does not start with a session header: type=${String(parsed.type)}`);
  }
  const header: Record<string, unknown> = { ...parsed };
  header.id = params.sessionId;
  header.cwd = params.cwd ?? process.cwd();
  if (params.parentSession) {
    header.parentSession = params.parentSession;
  } else {
    delete header.parentSession;
  }
  return header as unknown as SessionTranscriptHeader;
}

function trimmedKey(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The lead a restored chat hangs under, by the one rule (`leadKeyOf`). */
function leadOf(lineage: RestoreChatLineage | undefined): string | null {
  return leadKeyOf({
    reportsTo: trimmedKey(lineage?.reportsTo),
    spawnedBy: trimmedKey(lineage?.spawnedBy),
    parentSessionKey: trimmedKey(lineage?.parentSessionKey),
  });
}

/**
 * Write the chat's links onto its row and fill in what they imply.
 *
 * With a lead, `spawnDepth` and `rootSessionKey` come from the archive when
 * it carried them (the source's own stamp, which knows better than a
 * derivation from one row) and are derived through the ONE lineage rule
 * otherwise; the stamp fills only what is missing. Without a lead the chat
 * is a root of its own, so a depth or a root the archive carried for a lead
 * that is no longer there is dropped with it.
 */
function applyLineage(sessionKey: string, entry: SessionEntry, lineage: RestoreChatLineage | undefined) {
  const reportsTo = trimmedKey(lineage?.reportsTo);
  const spawnedBy = trimmedKey(lineage?.spawnedBy);
  const parentSessionKey = trimmedKey(lineage?.parentSessionKey);
  const children = (lineage?.childSessionKeys ?? []).map((key) => key.trim()).filter(Boolean);
  if (children.length > 0) {
    entry.childSessionKeys = [...new Set(children)];
  }
  if (!leadOf(lineage)) {
    delete entry.spawnDepth;
    return null;
  }
  if (reportsTo) {
    entry.reportsTo = reportsTo;
  }
  if (spawnedBy) {
    entry.spawnedBy = spawnedBy;
  }
  if (parentSessionKey) {
    entry.parentSessionKey = parentSessionKey;
  }
  const rootSessionKey = trimmedKey(lineage?.rootSessionKey);
  if (rootSessionKey) {
    entry.rootSessionKey = rootSessionKey;
  }
  return stampEntryLineage({ sessionKey, entry });
}

async function commitRestoredChatAuthorities(params: {
  storePath: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  projectId: string;
  now: number;
  title?: string | null;
  titleSource?: "user" | "auto" | "derived" | "system";
  catalogue?: Partial<Omit<ChatImportEntry, "sessionKey" | "sessionId" | "agentId">>;
  lineage: SessionLineage | null;
  messageCount: number;
  /** When set, derives `lastReply` and `lastReplyAt` from the restored transcript before announcing the chat. */
  transcriptPath?: string;
  /** Operator turns extracted from the restored transcript to record in `session_operator_last`. */
  operatorTurns?: readonly OperatorTurnAttribution[];
  /** Acting user id on this Arc for selective imports, when known. */
  operatorActor?: string;
  /** True when invoked as part of a full-instance restore rather than a chosen-chat import. */
  isFullRestore?: boolean;
}): Promise<void> {
  const { storePath, agentId, sessionKey, sessionId, projectId, now, title, titleSource, catalogue, lineage } = params;
  if (title !== undefined) {
    if (titleSource) {
      await SessionStore.setTitle(storePath, sessionKey, title, titleSource, {
        publish: false,
      });
    } else if (title) {
      // No recorded source: keep none, which is protected, rather than
      // `system`, which the auto-titler may replace (#825).
      await SessionStore.importTitleWithoutSource(storePath, sessionKey, title);
    }
  }

  // Membership first, then the catalogue row: `importChats` mirrors whatever
  // `session_projects` says, so stamping afterwards would leave the row's
  // mirror on Default until the next reconcile.
  await sessionIndexSetProjectIdsAsync([sessionKey], projectId);

  const timestamp = new Date(now).toISOString();
  dropPictureOfReplacedChat(sessionKey, sessionId);
  importChats([
    {
      ...catalogue,
      sessionKey,
      sessionId,
      agentId,
      ...(title !== undefined ? { title } : {}),
      ...(titleSource ? { titleSource } : {}),
      createdAt: catalogue?.createdAt ?? timestamp,
      updatedAt: catalogue?.updatedAt ?? timestamp,
    },
  ]);

  // The team view reads the lead, the root and the depth off the catalogue
  // row, projected once that row exists (the stamp rule, 2026-09-15).
  projectSessionLineage(sessionKey, lineage);

  // Record operator participation derived from the restored transcript before
  // announcing the row (and before boot unread migrations on old full restores).
  if (params.operatorTurns && params.operatorTurns.length > 0) {
    await recordRestoredOperatorParticipation({
      sessionKey,
      agentId,
      turns: params.operatorTurns,
      actor: params.operatorActor,
      isFullRestore: params.isFullRestore,
    });
  }

  // Derive the chat's last reply from the restored transcript before announcing
  // the row, so both full restores and chosen-chat imports show real replies
  // immediately and never carry forward deleted, redacted or trashed words.
  if (params.transcriptPath) {
    await refreshLastReply({ sessionKey, agentId, transcriptPath: params.transcriptPath });
  }

  // The sidebar, the search indexer and the history index all learn about a
  // chat from this event; without it a restored chat exists but is invisible.
  emitSessionIndexUpdated(sessionKey, {
    action: "adopt",
    agentId,
    sessionId,
    messageCount: params.messageCount,
  });
}

/**
 * Restore one chat into this instance: transcript, runtime row, title,
 * catalogue row and Project membership, in that order.
 *
 * The Project stamp goes through `sessionIndexSetProjectIdsAsync` rather than
 * `assignInitialSessionProject` or `changeSessionProject`. The first refuses a
 * chat that has already produced messages, which every restored chat has; the
 * second appends a "this chat moved project" notice to the transcript, which
 * would edit the conversation we are restoring. A restore is neither of those
 * events, so it writes the membership primitive both of them use -- through the
 * asynchronous form, because a restore is already `async` and the synchronous
 * one waits for a competing writer inside SQLite with the event loop stopped.
 */
export async function restoreChatSession(input: RestoreChatSessionInput): Promise<RestoreChatSessionResult> {
  const agentId = input.agentId.trim();
  const sessionKey = input.sessionKey.trim();
  if (!agentId) {
    throw new Error("restore_agent_id_required");
  }
  if (!sessionKey) {
    throw new Error("restore_session_key_required");
  }
  if (!existsSync(input.sourceTranscriptPath)) {
    throw new Error(`restore source transcript not found: ${input.sourceTranscriptPath}`);
  }

  // A taken generation slot is never written over: mint a fresh id and stamp
  // it into the header, so the file and its header agree and no live chat's
  // transcript can be replaced by an import.
  let sessionId = input.sessionId.trim();
  let transcriptPath = resolveSessionTranscriptPath(sessionId, agentId);
  let mintedNewSessionId = false;
  // Anything at the path takes the slot, a link included: it is never written through (#169).
  if (lstatSync(transcriptPath, { throwIfNoEntry: false })) {
    sessionId = randomUUID();
    transcriptPath = resolveSessionTranscriptPath(sessionId, agentId);
    mintedNewSessionId = true;
  }

  const participationCollector =
    input.recordOperatorParticipation === false ? null : createTranscriptParticipationCollector(sessionKey);
  const entryLines = await copyTranscriptWithHeader({
    sourcePath: input.sourceTranscriptPath,
    targetPath: transcriptPath,
    sessionId,
    cwd: input.cwd,
    parentSession: input.parentSession !== undefined ? input.parentSession : leadOf(input.lineage),
    transformLine: input.transformLine,
    onEntryLine: participationCollector?.observeLine,
  });
  const operatorTurns = participationCollector ? participationCollector.finish() : [];

  const storePath = input.storePath ?? sessionStorePathForAgent(agentId);
  const now = Date.now();
  const entry: SessionEntry = {
    ...input.runtime,
    sessionId,
    updatedAt: now,
    // Its catalogue keeps the original creation time; this says it came back now.
    importedAt: now,
  };
  // The resolver derives the transcript path from sessionId. A stored
  // sessionFile is the single most common drift vector, so it never survives
  // a restore even if the archive carried one.
  delete entry.sessionFile;
  // Another chat's key is only ever written from `lineage`, where the caller
  // has mapped it to this instance: a key copied through from the source row
  // would point at a chat that is not here.
  for (const key of LINEAGE_ENTRY_KEYS) {
    delete entry[key];
  }
  const lineage = applyLineage(sessionKey, entry, input.lineage);
  // Whole: an import may replace a chat in the Trash, whose row is still here,
  // and it brings its own place.
  await SessionStore.replace(storePath, sessionKey, entry);

  await commitRestoredChatAuthorities({
    storePath,
    agentId,
    sessionKey,
    sessionId,
    projectId: input.projectId,
    now,
    title: input.title,
    titleSource: input.titleSource,
    catalogue: input.catalogue,
    lineage,
    messageCount: input.catalogue?.messageCount ?? entryLines,
    transcriptPath,
    operatorTurns,
    operatorActor: input.operatorActor,
    isFullRestore: input.isFullRestore,
  });

  return {
    sessionKey,
    sessionId,
    transcriptPath,
    entryLines,
    mintedNewSessionId,
    undo: async () => {
      await rm(transcriptPath, { force: true });
      // Only while the row still holds the generation we wrote: a chat that
      // has since been repointed elsewhere is not ours to delete.
      await SessionStore.deleteIfSessionId(storePath, sessionKey, sessionId);
      deleteChats([sessionKey]);
      emitSessionIndexUpdated(sessionKey, { action: "delete", agentId, sessionId });
    },
  };
}

/**
 * Adopt a transcript that is ALREADY on disk into every authority at once,
 * sharing the sanctioned restore seam's title, Project, catalogue, lineage,
 * and domain-event commit order.
 *
 * Unlike `restoreChatSession`, this never copies or overwrites the transcript
 * file and never mints a new generation id. Instead it atomically refuses a
 * generation conflict when `sessionKey` already points at a different
 * `sessionId` (old tracker #66 recovery safety).
 */
export async function adoptChatSession(input: AdoptChatSessionInput): Promise<AdoptChatSessionResult> {
  const agentId = input.agentId.trim();
  const sessionKey = input.sessionKey.trim();
  const sessionId = input.sessionId.trim();
  if (!agentId) {
    throw new Error("restore_agent_id_required");
  }
  if (!sessionKey) {
    throw new Error("restore_session_key_required");
  }
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new Error(`invalid_session_id: ${sessionId}`);
  }

  const transcriptPath = input.transcriptPath?.trim() || resolveSessionTranscriptPath(sessionId, agentId);
  if (!input.skipExistenceCheck) {
    let isRegularFile = false;
    try {
      isRegularFile = statSync(transcriptPath).isFile();
    } catch {
      isRegularFile = false;
    }
    if (!isRegularFile) {
      throw new Error(`target JSONL not found for sessionId=${sessionId} (pass skipExistenceCheck=true to override)`);
    }
  }

  const storePath = input.storePath ?? sessionStorePathForAgent(agentId);
  const now = Date.now();
  let created = false;
  let previousSessionId: string | undefined;
  let previousParentKey: string | undefined;
  let lineage: SessionLineage | null = null;
  let writtenEntry: SessionEntry | undefined;

  await SessionStore.mutate(
    storePath,
    sessionKey,
    (existing) => {
      // Race safety: refuse rather than overwrite a live entry that already
      // points at a different generation.
      if (existing?.sessionId && existing.sessionId !== sessionId) {
        throw new Error(
          `entry_exists_with_different_sessionId: ${sessionKey} -> ${existing.sessionId} (refusing adopt to ${sessionId})`,
        );
      }
      created = !existing;
      previousSessionId = existing?.sessionId;
      previousParentKey = leadKeyOf(existing) ?? undefined;

      const next: SessionEntry = input.buildRuntimeEntry
        ? { ...input.buildRuntimeEntry(existing, now), sessionId, updatedAt: now }
        : {
            ...existing,
            ...input.runtime,
            sessionId,
            updatedAt: now,
          };
      // Drop redundant sessionFile so the canon resolver derives the path from sessionId.
      delete next.sessionFile;
      // Clear any stale deletedAt marker left from a prior soft-delete.
      delete (next as Record<string, unknown>).deletedAt;

      if (input.lineage !== undefined) {
        for (const key of LINEAGE_ENTRY_KEYS) {
          delete next[key];
        }
        lineage = applyLineage(sessionKey, next, input.lineage);
      } else {
        lineage = stampEntryLineage({ sessionKey, entry: next });
      }
      writtenEntry = next;
      return next;
    },
    // An explicit lineage change (reparenting) intentionally rewrites reportsTo / rootSessionKey.
    input.lineage !== undefined ? { preserveLoadState: false } : undefined,
  );

  if (!writtenEntry) {
    throw new Error(`failed to persist adopted session entry: ${sessionKey}`);
  }

  await commitRestoredChatAuthorities({
    storePath,
    agentId,
    sessionKey,
    sessionId,
    projectId: input.projectId,
    now,
    title: input.title,
    titleSource: input.titleSource,
    catalogue: input.catalogue,
    lineage,
    messageCount: input.messageCount ?? input.catalogue?.messageCount ?? 0,
  });

  return {
    sessionKey,
    sessionId,
    transcriptPath,
    created,
    previousSessionId,
    previousParentKey,
    entry: writtenEntry,
    lineage,
    undo: async () => {
      // Never remove the pre-existing transcript file on disk; only roll back
      // the store and catalogue row we created.
      if (created) {
        await SessionStore.deleteIfSessionId(storePath, sessionKey, sessionId);
        deleteChats([sessionKey]);
        emitSessionIndexUpdated(sessionKey, { action: "delete", agentId, sessionId });
      }
    },
  };
}
