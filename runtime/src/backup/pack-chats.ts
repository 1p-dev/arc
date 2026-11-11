// The chat packer: a conversation as a portable entity.
//
// A chat is not one record. Its messages are a JSONL transcript under the
// canon agents dir, its runtime state is a `sessions.db` row, its catalogue
// row and Project membership are in `1p.db`, and its uploads are files in a
// workspace. This packer writes all four into one entity, and refuses to put
// anything machine-specific into the archive: absolute paths, provider account
// ids, channel delivery authority and foreign coding-harness session identity
// are stripped rather than redacted, because they mean nothing on the target.
//
// The transcript is streamed, never materialised. It is copied byte for byte
// unless the export is running without secrets, in which case each line goes
// through the same token redaction the logs use.

import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../agents/policy/system-agents.js";
import { getChat, listChats } from "../chat-catalog/store.js";
import type { ChatRecord } from "../chat-catalog/types.js";
import { resolveSessionTranscriptPath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { redactSensitiveText } from "../logging/redact.js";
import { orchestrationDataDir as dataDir } from "../player-one-db/orchestration-store.js";
import { chatAttachmentArchivePath, resolveChatAttachmentPath } from "../sessions/chat-attachment-files.js";
import type { ChatAttachmentManifestRef } from "../sessions/chat-attachment-manifest.js";
import { extractAttachmentManifestFromText } from "../sessions/chat-attachment-manifest.js";
import { sessionStorePathForAgent } from "../sessions/session-restore.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { depId } from "./manifest.js";
import { leftOutAsSecret } from "./pack-files.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { EmptyEntityError, type EntityPacker } from "./pack-types.js";
import { countFromAll, listPageFromAll } from "./paging.js";
import { SizingPartWriter } from "./sizing-writer.js";
import { sha256Buffer } from "./zip-stream.js";

/** Chats belonging to these agents are never portable. */
const NON_PORTABLE_AGENT_IDS = new Set([PASSTHROUGH_AGENT_ID, ENGRAM_AGENT_ID]);

/**
 * Bundle format version, independent of the archive schema version.
 *
 * 1: `links.parentSessionKey` held the lead whichever row field had it.
 * 2 (2026-10-09): the row's own `spawnedBy`, `parentSessionKey` and
 *    `rootSessionKey` travel as themselves, so a restore can write them back.
 */
export const CHAT_BUNDLE_VERSION = 2;

export type ChatBundleAttachment = ChatAttachmentManifestRef & {
  /** Where the bytes live in the archive. Absent when the file was not found. */
  archivePath?: string;
  missing?: boolean;
};

export type ChatBundle = {
  bundleVersion: number;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  /** Source Project id. Mapped through the import plan on restore. */
  projectId: string;
  title: string | null;
  titleSource: ChatRecord["titleSource"];
  /** Header fields preserved from the source transcript. */
  header: {
    version?: number;
    playerOneSessionVersion?: number;
    timestamp?: string;
  };
  /** Catalogue row, minus identity and membership. */
  catalogue: Record<string, unknown>;
  /** Portable runtime fields, allow-listed. */
  runtime: Record<string, unknown>;
  /**
   * Every other chat this one names, as source keys. The applier maps each
   * through the plan and writes it back, or drops it when it points at a chat
   * that is neither in the archive nor on the target.
   */
  links: {
    /** The lead that spawned this chat, as the spawn paths record it. */
    spawnedBy: string | null;
    /** The lead a dashboard-created child records. */
    parentSessionKey: string | null;
    /** The top of the chat's tree, as its row caches it. */
    rootSessionKey: string | null;
    childSessionKeys: string[];
    handoffFromSessionKey: string | null;
  };
  attachments: ChatBundleAttachment[];
  transcript: {
    path: string;
    entryLines: number;
    bytes: number;
    /** True when each line was passed through token redaction. */
    redacted: boolean;
  };
};

/**
 * The runtime fields that travel, by name.
 *
 * An allow-list, not a deny-list: `SessionEntry` gains fields regularly, and a
 * deny-list silently exports the next one. Anything absent here is either
 * machine-specific (paths, exec hosts), account authority (channel accounts,
 * auth profiles), foreign harness identity (ACP, CLI session ids) or
 * per-process state that means nothing after a move.
 */
const PORTABLE_RUNTIME_KEYS = [
  "playerOneSessionVersion",
  "chatType",
  "thinkingLevel",
  "fastMode",
  "verboseLevel",
  "reasoningLevel",
  "elevatedLevel",
  "ttsAuto",
  "responseUsage",
  "execSecurity",
  "execAsk",
  "providerOverride",
  "modelOverride",
  "modelInitiatedBy",
  "model",
  "modelProvider",
  "usageModel",
  "usageModelProvider",
  "queueMode",
  "queueDebounceMs",
  "queueCap",
  "queueDrop",
  "groupActivation",
  "sendPolicy",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "totalTokensFresh",
  "lastCallOutputTokens",
  "estimatedCostUsd",
  "cacheRead",
  "cacheWrite",
  "contextTokens",
  "compactionCount",
  "label",
  "displayName",
  "subject",
  "todos",
  "spawnDepth",
  "subagentRole",
  "subagentControlScope",
  "subagentRoutingScope",
  "forkedFromParent",
  "startedAt",
  "endedAt",
  "runtimeMs",
  "status",
  "systemSent",
] as const satisfies readonly (keyof SessionEntry)[];

/** Origin fields that are user-visible conversation metadata, not authority. */
const PORTABLE_ORIGIN_KEYS = ["label", "provider", "surface", "chatType", "from", "to"] as const;

export function portableChatRuntime(entry: SessionEntry | undefined): Record<string, unknown> {
  if (!entry) {
    return {};
  }
  const source = entry as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of PORTABLE_RUNTIME_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  if (entry.origin && typeof entry.origin === "object") {
    const origin: Record<string, unknown> = {};
    const sourceOrigin = entry.origin as unknown as Record<string, unknown>;
    for (const key of PORTABLE_ORIGIN_KEYS) {
      if (sourceOrigin[key] !== undefined) {
        origin[key] = sourceOrigin[key];
      }
    }
    if (Object.keys(origin).length > 0) {
      out.origin = origin;
    }
  }
  return out;
}

export function portableChatCatalogue(record: ChatRecord): Record<string, unknown> {
  const {
    sessionKey: _sessionKey,
    sessionId: _sessionId,
    agentId: _agentId,
    projectId: _projectId,
    title: _title,
    titleSource: _titleSource,
    titleSetByUser: _titleSetByUser,
    titleSetByAuto: _titleSetByAuto,
    deletedAt: _deletedAt,
    ...portable
  } = record;
  return portable as unknown as Record<string, unknown>;
}

function chatAgentId(record: ChatRecord): string {
  return record.agentId.trim();
}

function isPortableChat(record: ChatRecord): boolean {
  return Boolean(record.sessionId.trim()) && !NON_PORTABLE_AGENT_IDS.has(chatAgentId(record));
}

/** Every active chat in the given Projects, paged (the catalogue caps a page at 500). */
async function listChatsInProjects(projectIds: readonly string[] | undefined): Promise<ChatRecord[]> {
  const scopes = projectIds && projectIds.length > 0 ? [...projectIds] : [undefined];
  const seen = new Set<string>();
  const out: ChatRecord[] = [];
  for (const projectId of scopes) {
    let skip = 0;
    for (;;) {
      // Thousands of chats are read a page at a time, with the event loop's turns between.
      await yieldTurnIfDue();
      const page = listChats({ ...(projectId ? { projectId } : {}), limit: 500, skip });
      for (const record of page) {
        if (seen.has(record.sessionKey) || !isPortableChat(record)) {
          continue;
        }
        seen.add(record.sessionKey);
        out.push(record);
      }
      if (page.length < 500) {
        break;
      }
      skip += page.length;
    }
  }
  return out;
}

function chatDisplayName(record: ChatRecord): string {
  return record.title?.trim() || record.firstText?.trim()?.slice(0, 80) || record.sessionKey;
}

/**
 * Chats are not project-graph members (their membership lives in
 * `session_projects`, not `project_links`), so the shared scope validator
 * cannot filter an explicit id list for them. This packer therefore enforces
 * the export scope itself: a crafted request naming a chat outside the scope
 * is refused rather than quietly widening the archive.
 */
function assertChatInScope(record: ChatRecord, projectIds: readonly string[] | undefined): void {
  if (!projectIds || projectIds.length === 0) {
    return;
  }
  if (!projectIds.includes(record.projectId)) {
    throw new Error(`backup: chat '${record.sessionKey}' is outside the selected project scope`);
  }
}

type TranscriptScan = {
  entryLines: number;
  attachments: ChatAttachmentManifestRef[];
};

/**
 * One streaming pass over the transcript: collect the attachment references
 * every user message carries, and (when redacting) write the redacted copy
 * that will be appended to the archive.
 */
async function scanTranscript(params: { sourcePath: string; redactedCopyPath?: string }): Promise<TranscriptScan> {
  const input = createReadStream(params.sourcePath, { encoding: "utf-8" });
  const reader = createInterface({ input, crlfDelay: Infinity });
  const output = params.redactedCopyPath ? createWriteStream(params.redactedCopyPath, { encoding: "utf-8" }) : null;
  // A listener from the start: the stream's open fails asynchronously when its directory
  // is gone, and an `error` with no listener is an uncaught exception in the gateway.
  // Recorded here, it fails this pack (and the export) at the next write or at the end.
  const outputFailure: { error: Error | null } = { error: null };
  output?.on("error", (err) => {
    outputFailure.error ??= err;
  });
  const attachments: ChatAttachmentManifestRef[] = [];
  const seen = new Set<string>();
  let entryLines = 0;

  const write = async (text: string): Promise<void> => {
    if (outputFailure.error) {
      throw outputFailure.error;
    }
    if (output && !output.write(text)) {
      await once(output, "drain");
    }
  };

  try {
    for await (const line of reader) {
      if (!line.trim()) {
        continue;
      }
      entryLines += 1;
      for (const ref of attachmentRefsInLine(line)) {
        const key = `${ref.workspaceId}:${ref.path}`;
        if (!seen.has(key)) {
          seen.add(key);
          attachments.push(ref);
        }
      }
      if (output) {
        await write(`${redactSensitiveText(line, { mode: "tools" })}\n`);
      }
    }
  } finally {
    reader.close();
    if (output && !output.destroyed) {
      output.end();
      await once(output, "close");
    }
  }
  if (outputFailure.error) {
    throw outputFailure.error;
  }
  return { entryLines, attachments };
}

/** True for a file that is not a link (lstat), the only kind an attachment is carried as. */
function isPlainFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** The marker every user message carrying attachments holds, as bytes, for the estimate's scan. */
const ATTACHMENTS_MARKER = Buffer.from("<chat-attachments>", "utf8");
const NEWLINE = 0x0a;

/** What the estimate's search found in one transcript, and how far it read. */
interface SizingScan {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** Bytes read, up to and including the last newline: where the next search picks up. */
  readTo: number;
  /** The SHA-256 of the last bytes before `readTo`, so a rewritten transcript is read again from the start. */
  tail: string;
  /** Complete lines up to `readTo`. */
  lines: number;
  attachments: ChatAttachmentManifestRef[];
}

/** How many bytes before `readTo` stand for what was read. */
const SIZING_TAIL_BYTES = 4096;

/**
 * Each transcript's last search, by path. A transcript is appended to and
 * only grows, so the next estimate reads only what was added; one that shrank,
 * was replaced or changed before that point is read again from the start.
 */
const sizingScans = new Map<string, SizingScan>();

async function tailDigest(sourcePath: string, readTo: number): Promise<string> {
  const start = Math.max(0, readTo - SIZING_TAIL_BYTES);
  const handle = await open(sourcePath, "r");
  try {
    const buffer = Buffer.alloc(readTo - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
  } finally {
    await handle.close();
  }
}

/**
 * What `scanTranscript` collects, read the fast way for an estimate: the bytes
 * are searched for the attachments marker and only a line that holds it is
 * decoded and parsed, so a large transcript costs about what reading it does,
 * and a transcript read before costs what was added since. The line count is
 * the newlines, an upper bound of the entry lines.
 */
async function scanTranscriptForSizing(sourcePath: string): Promise<TranscriptScan> {
  const info = await stat(sourcePath);
  let earlier = sizingScans.get(sourcePath);
  if (
    earlier &&
    earlier.dev === info.dev &&
    earlier.ino === info.ino &&
    earlier.size === info.size &&
    earlier.mtimeMs === info.mtimeMs
  ) {
    return {
      entryLines: earlier.lines + (earlier.readTo < earlier.size ? 1 : 0),
      attachments: [...earlier.attachments],
    };
  }
  if (
    earlier &&
    (earlier.dev !== info.dev ||
      earlier.ino !== info.ino ||
      info.size < earlier.readTo ||
      (await tailDigest(sourcePath, earlier.readTo)) !== earlier.tail)
  ) {
    earlier = undefined;
  }
  const attachments: ChatAttachmentManifestRef[] = [...(earlier?.attachments ?? [])];
  const seen = new Set(attachments.map((ref) => `${ref.workspaceId}:${ref.path}`));
  let lines = earlier?.lines ?? 0;
  let readTo = earlier?.readTo ?? 0;
  const scanLine = (line: Buffer): void => {
    if (!line.includes(ATTACHMENTS_MARKER)) {
      return;
    }
    for (const ref of attachmentRefsInLine(line.toString("utf8"))) {
      const key = `${ref.workspaceId}:${ref.path}`;
      if (!seen.has(key)) {
        seen.add(key);
        attachments.push(ref);
      }
    }
  };
  const scanLines = (region: Buffer): void => {
    let at = region.indexOf(ATTACHMENTS_MARKER);
    while (at >= 0) {
      const start = region.lastIndexOf(NEWLINE, at) + 1;
      const newline = region.indexOf(NEWLINE, at);
      const end = newline < 0 ? region.length : newline;
      scanLine(region.subarray(start, end));
      at = region.indexOf(ATTACHMENTS_MARKER, end);
    }
  };
  // The pieces of the line still open at the end of the last chunk, joined once it ends.
  let pending: Buffer[] = [];
  let offset = readTo;
  for await (const chunk of createReadStream(sourcePath, { start: readTo, highWaterMark: 1024 * 1024 })) {
    const bytes = chunk as Buffer;
    const chunkStart = offset;
    offset += bytes.length;
    const first = bytes.indexOf(NEWLINE);
    if (first < 0) {
      pending.push(bytes);
      continue;
    }
    scanLine(pending.length > 0 ? Buffer.concat([...pending, bytes.subarray(0, first)]) : bytes.subarray(0, first));
    const last = bytes.lastIndexOf(NEWLINE);
    if (last > first) {
      scanLines(bytes.subarray(first + 1, last));
    }
    for (let at = first; at >= 0; at = bytes.indexOf(NEWLINE, at + 1)) {
      lines += 1;
    }
    readTo = chunkStart + last + 1;
    pending = last + 1 < bytes.length ? [bytes.subarray(last + 1)] : [];
  }
  // The last line, still being written, is searched now and again next time.
  if (pending.length > 0) {
    scanLine(Buffer.concat(pending));
  }
  sizingScans.set(sourcePath, {
    dev: info.dev,
    ino: info.ino,
    size: offset,
    mtimeMs: info.mtimeMs,
    readTo,
    tail: await tailDigest(sourcePath, readTo),
    lines,
    attachments: [...attachments],
  });
  return { entryLines: lines + (pending.length > 0 ? 1 : 0), attachments };
}

/**
 * Mask token-shaped strings anywhere in the bundle, leaving every other value
 * as it is.
 *
 * NOT `redactSecrets`, which replaces the whole value of any secret-NAMED key
 * with a sentinel. A chat row is full of names that look secret and hold
 * numbers -- `inputTokens`, `totalTokens`, `lastTurnCacheReadTokens` -- and
 * that sweep turned every usage counter into the string "__REDACTED__", which
 * the catalogue then refuses on import. So a no-secrets export, the default,
 * produced an archive that could not be imported. Found on mai, not in the
 * unit tests, because every import test until then ran with secrets on.
 *
 * There is nothing credential-shaped in this bundle to protect by name: the
 * runtime fields are allow-listed and the catalogue is a fixed schema of
 * counts, timestamps, flags and message previews. What does need protecting is
 * the same thing the transcript needs protecting from, and it gets the same
 * treatment: a preview holding a token would otherwise travel in clear beside
 * a transcript that had just had it masked out.
 */
export function maskBundleStrings<T>(value: T): T {
  if (typeof value === "string") {
    return redactSensitiveText(value, { mode: "tools" }) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskBundleStrings(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, maskBundleStrings(item)]),
    ) as unknown as T;
  }
  return value;
}

/** Pull attachment manifest refs out of one transcript line's message text. */
export function attachmentRefsInLine(line: string): ChatAttachmentManifestRef[] {
  if (!line.includes("<chat-attachments>")) {
    return [];
  }
  let parsed: { message?: { content?: unknown } };
  try {
    parsed = JSON.parse(line) as { message?: { content?: unknown } };
  } catch {
    return [];
  }
  const content = parsed.message?.content;
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  return extractAttachmentManifestFromText(text).attachments;
}

/** Scratch space for the backup engine's own temporary files, under the gateway's data dir. */
export function backupTempDir(): string {
  const dir = join(dataDir(), "backups", "tmp");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const chatPacker: EntityPacker = {
  type: "chat",
  list(selection, context) {
    const projectIds = context?.projectIds;
    if (selection === "all") {
      return listChatsInProjects(projectIds).then((records) =>
        records.map((record) => ({
          id: record.sessionKey,
          name: chatDisplayName(record),
        })),
      );
    }
    return selection.map((sessionKey) => {
      const record = getChat(sessionKey);
      if (!record) {
        return { id: sessionKey, name: sessionKey };
      }
      assertChatInScope(record, projectIds);
      return { id: sessionKey, name: chatDisplayName(record) };
    });
  },
  listPage: (request, context) => listPageFromAll(chatPacker, request, context),
  count: (context) => countFromAll(chatPacker, context),
  deps(id) {
    const record = getChat(id);
    if (!record) {
      return [];
    }
    const deps = new Set<string>([depId("agent", chatAgentId(record))]);
    // A chat travels with the subagent runs linked to it, the way Trash moves
    // the tree: a restored parent whose children are absent shows tool calls
    // into conversations that do not exist.
    const runtime = SessionStore.get(sessionStorePathForAgent(chatAgentId(record)), id);
    for (const childKey of runtime?.childSessionKeys ?? []) {
      const child = getChat(childKey);
      if (child && isPortableChat(child)) {
        deps.add(depId("chat", childKey));
      }
    }
    return [...deps];
  },
  async pack(id, ctx) {
    const record = getChat(id);
    if (!record) {
      throw new Error(`chat not found: ${id}`);
    }
    assertChatInScope(record, ctx.projectIds);
    const agentId = chatAgentId(record);
    if (NON_PORTABLE_AGENT_IDS.has(agentId)) {
      throw new Error(`chat '${id}' belongs to a system agent and is not portable`);
    }

    const transcriptPath = resolveSessionTranscriptPath(record.sessionId, agentId);
    if (!existsSync(transcriptPath)) {
      // Nothing failed: the conversation's messages are simply not on disk any
      // more. The export records it and moves on rather than refusing.
      throw new EmptyEntityError("chat", id, `chat transcript is absent: ${record.sessionId}`);
    }

    const segment = flowArchiveSegment(id);
    const archiveTranscriptPath = `chats/${segment}/transcript.jsonl`;
    const redact = !ctx.includeSecrets;
    // An estimate writes no redacted copy: it searches the transcript for its attachments and sizes it.
    const sizing = ctx.writer instanceof SizingPartWriter ? ctx.writer : null;
    const tempPath =
      redact && !sizing ? join(backupTempDir(), `${segment}.${randomUUID().slice(0, 8)}.jsonl`) : undefined;

    let scan: TranscriptScan;
    try {
      scan = sizing
        ? await scanTranscriptForSizing(transcriptPath)
        : await scanTranscript({ sourcePath: transcriptPath, redactedCopyPath: tempPath });

      let transcriptBytes: number;
      if (sizing) {
        // A redacted copy drops blank lines and masks each credential with a
        // shorter mask, then ends on a newline the transcript may lack. (Only a
        // value of one or two characters masks longer, as three asterisks.)
        transcriptBytes = statSync(transcriptPath).size + (redact ? 1 : 0);
        await sizing.measureFile(archiveTranscriptPath, transcriptBytes, transcriptPath);
      } else {
        const packedFrom = tempPath ?? transcriptPath;
        transcriptBytes = statSync(packedFrom).size;
        await ctx.writer.appendFile(packedFrom, archiveTranscriptPath);
      }

      const attachments: ChatBundleAttachment[] = [];
      for (const ref of scan.attachments) {
        const absolute = await resolveChatAttachmentPath(ref);
        // A link is never followed out of the workspace: an upload that is one counts as missing.
        if (!absolute || !isPlainFile(absolute)) {
          attachments.push({ ...ref, missing: true });
          continue;
        }
        const archivePath = chatAttachmentArchivePath(segment, ref);
        // An upload named like a credential store stays out of a backup without
        // secrets, as it would in its Workspace, and is listed as left out.
        if (leftOutAsSecret(ctx, ref.path, archivePath)) {
          attachments.push({ ...ref, missing: true });
          continue;
        }
        await ctx.writer.appendFile(absolute, archivePath);
        attachments.push({ ...ref, archivePath });
      }

      const runtime = SessionStore.get(sessionStorePathForAgent(agentId), id);
      const header = readTranscriptHeaderFields(transcriptPath);
      const bundle: ChatBundle = {
        bundleVersion: CHAT_BUNDLE_VERSION,
        sessionKey: id,
        sessionId: record.sessionId,
        agentId,
        projectId: record.projectId,
        title: record.title,
        titleSource: record.titleSource,
        header,
        catalogue: portableChatCatalogue(record),
        runtime: portableChatRuntime(runtime),
        links: {
          spawnedBy: runtime?.spawnedBy ?? null,
          parentSessionKey: runtime?.parentSessionKey ?? null,
          rootSessionKey: runtime?.rootSessionKey ?? null,
          childSessionKeys: [...(runtime?.childSessionKeys ?? [])],
          handoffFromSessionKey: record.handoffFromSessionKey,
        },
        attachments,
        transcript: {
          path: archiveTranscriptPath,
          entryLines: scan.entryLines,
          bytes: transcriptBytes,
          redacted: redact,
        },
      };

      const payload = ctx.includeSecrets ? bundle : maskBundleStrings(bundle);
      const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf-8");
      const path = `chats/${segment}/chat.json`;
      await ctx.writer.append(path, buf);

      return {
        type: "chat",
        id,
        name: chatDisplayName(record),
        path,
        sha256: sha256Buffer(buf),
        bytes: buf.length,
        deps: await this.deps(id, { projectIds: ctx.projectIds }),
        partNumber: ctx.writer.openPartNumber,
        logicalKey: id,
      };
    } finally {
      if (tempPath) {
        rmSync(tempPath, { force: true });
      }
    }
  },
};

/**
 * Read the header fields worth preserving, reading only the first block of the
 * file. A transcript can be hundreds of megabytes and its header is the first
 * line, so this never opens the whole thing.
 */
function readTranscriptHeaderFields(transcriptPath: string): ChatBundle["header"] {
  let handle: number | undefined;
  try {
    handle = openSync(transcriptPath, "r");
    const buffer = Buffer.allocUnsafe(8192);
    const read = readSync(handle, buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, read).toString("utf-8").split("\n", 1)[0];
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    return {
      ...(typeof parsed.version === "number" ? { version: parsed.version } : {}),
      ...(typeof parsed.playerOneSessionVersion === "number"
        ? { playerOneSessionVersion: parsed.playerOneSessionVersion }
        : {}),
      ...(typeof parsed.timestamp === "string" ? { timestamp: parsed.timestamp } : {}),
    };
  } catch {
    return {};
  } finally {
    if (handle !== undefined) {
      closeSync(handle);
    }
  }
}
