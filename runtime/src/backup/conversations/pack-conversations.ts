// Conversation files, packed into a standard chat archive.
//
// The archive is the one the Backups page writes: a zip part with `part.json`,
// one `chats/<segment>/` folder per chat holding its bundle, its transcript and
// its attachments, and the master manifest last. Nothing downstream knows these
// chats came from another assistant: preview, plan and apply are the ordinary
// import's, so collisions, the review and the undo on failure are too.
//
// A conversation that cannot be imported as written is refused with what is
// wrong, and the rest are packed. A file a conversation names that is not
// there, or is a link, is left out and reported, as the chat packer does for a
// missing upload; the chat still imports.

import { mimeFromFilePath } from "../../media/mime.js";
import { chatAttachmentArchivePath } from "../../sessions/chat-attachment-files.js";
import type { ChatAttachmentManifestRef } from "../../sessions/chat-attachment-manifest-codec.js";
import { buildMasterManifest } from "../export.js";
import type { ManifestEntity } from "../manifest.js";
import { CHAT_BUNDLE_VERSION, type ChatBundle, type ChatBundleAttachment } from "../pack-chats.js";
import { flowArchiveSegment } from "../pack-flows.js";
import { sha256Buffer, ZipPartWriter, type WrittenPart } from "../zip-stream.js";
import { conversationCatalogue, conversationTitle, storedFileName } from "./conversation-bundle.js";
import { parseConversationFile, type ConversationFile } from "./conversation-file.js";
import { importedChatKey, importedSessionId } from "./conversation-key.js";
import { CONVERSATION_FILES_PER_IMPORT, safeRelativePath, type ConversationSource } from "./conversation-source.js";
import { buildConversationTranscript } from "./conversation-transcript.js";

/** The largest single file a conversation carries in. */
export const CONVERSATION_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;

export type ConversationPackDeps = {
  now: () => number;
  newId: () => string;
  agentExists: (agentId: string) => boolean;
  projectExists: (projectId: string) => boolean;
  agentInProject: (agentId: string, projectId: string) => boolean;
  /** The project's default workspace, where a chat's files land; null when it has none. */
  defaultWorkspaceId: (projectId: string) => Promise<string | null>;
};

export type PackedConversation = {
  file: string;
  sessionKey: string;
  title: string;
  projectId: string;
  agentId: string;
  messages: number;
  files: number;
};

export type ConversationPackResult = {
  parts: WrittenPart[];
  packed: PackedConversation[];
  refused: Array<{ file: string; problems: string[] }>;
  /** Files a packed conversation names that were left out, and why. */
  leftOut: Array<{ file: string; path: string; reason: "missing" | "unsafe" | "too_large" }>;
  /** True when the folder held more conversation files than one import takes. */
  truncated: boolean;
};

export type PackConversationsParams = {
  source: ConversationSource;
  outDir: string;
  exportId: string;
  actor: string;
  platformVersion: string;
  deps: ConversationPackDeps;
};

type Checked = { ok: true; conversation: ConversationFile; agentId: string } | { ok: false; problems: string[] };

function checkLive(conversation: ConversationFile, deps: ConversationPackDeps, seen: Set<string>): Checked {
  const agentId = conversation.agentId ?? "main";
  const problems: string[] = [];
  if (!deps.projectExists(conversation.projectId)) {
    problems.push(`/projectId: no project ${conversation.projectId} on this instance`);
  } else if (!deps.agentExists(agentId)) {
    problems.push(`/agentId: no agent ${agentId} on this instance`);
  } else if (!deps.agentInProject(agentId, conversation.projectId)) {
    problems.push(`/agentId: ${agentId} is not a member of project ${conversation.projectId}`);
  }
  conversation.messages.forEach((message, index) => {
    message.files?.forEach((file, fileIndex) => {
      if (!safeRelativePath(file.path)) {
        problems.push(
          `/messages/${index}/files/${fileIndex}/path: not a relative path inside the conversation's folder`,
        );
      }
    });
  });
  const key = importedChatKey(agentId, conversation.source, conversation.sourceId);
  if (seen.has(key)) {
    problems.push(`/sourceId: ${conversation.sourceId} appears twice in this import`);
  }
  if (problems.length > 0) {
    return { ok: false, problems };
  }
  seen.add(key);
  return { ok: true, conversation, agentId };
}

export async function packConversations(params: PackConversationsParams): Promise<ConversationPackResult> {
  const { source, deps } = params;
  const result: ConversationPackResult = { parts: [], packed: [], refused: [], leftOut: [], truncated: false };
  const names = await source.list();
  result.truncated = names.length > CONVERSATION_FILES_PER_IMPORT;

  const writer = new ZipPartWriter({ outDir: params.outDir, exportId: params.exportId });
  const entities: ManifestEntity[] = [];
  const seen = new Set<string>();

  for (const name of names.slice(0, CONVERSATION_FILES_PER_IMPORT)) {
    let text: string | null;
    try {
      text = await source.readText(name);
    } catch (cause) {
      result.refused.push({ file: name, problems: [readFailure(cause)] });
      continue;
    }
    if (text === null) {
      result.refused.push({ file: name, problems: ["the file is no longer there"] });
      continue;
    }
    const parsed = parseConversationFile(text);
    if (!parsed.ok) {
      result.refused.push({ file: name, problems: parsed.problems });
      continue;
    }
    const checked = checkLive(parsed.value, deps, seen);
    if (!checked.ok) {
      result.refused.push({ file: name, problems: checked.problems });
      continue;
    }
    const workspaceId = await deps.defaultWorkspaceId(checked.conversation.projectId);
    if (!workspaceId) {
      result.refused.push({
        file: name,
        problems: [`/projectId: project ${checked.conversation.projectId} has no default workspace`],
      });
      continue;
    }
    const entity = await packOne({
      name,
      conversation: checked.conversation,
      agentId: checked.agentId,
      workspaceId,
      writer,
      source,
      deps,
      result,
    });
    entities.push(entity);
  }

  // The manifest's part is opened before its count is read, as the export does,
  // so the count includes the part the manifest lands in.
  await writer.ensureOpen();
  const master = await buildMasterManifest({
    exportId: params.exportId,
    partCount: writer.openPartNumber,
    platformVersion: params.platformVersion,
    actor: params.actor,
    options: {
      selection: { chats: entities.map((entity) => entity.id) },
      flags: { includeDependencies: false, includeWorkspaceFiles: false, includeSecrets: false },
      scope: { kind: "allProjects" },
    },
    projects: [],
    graph: { projects: [], memberships: [], globalLinks: [], foldSourceConnections: [] },
    entities,
    skipped: [],
    restoredBytes: writer.appendedBytes,
    encrypted: false,
  });
  await writer.append("manifest.json", JSON.stringify(master, null, 2));
  result.parts = await writer.close();
  return result;
}

function readFailure(cause: unknown): string {
  const code = cause instanceof Error ? cause.message : "";
  const tooLarge = cause instanceof Error && (cause.cause as NodeJS.ErrnoException | undefined)?.code === "EFBIG";
  if (tooLarge) {
    return "the file is larger than a conversation file may be";
  }
  return code === "conversation_path_unsafe"
    ? "the file is a link or not a regular file"
    : "the file could not be read";
}

async function packOne(params: {
  name: string;
  conversation: ConversationFile;
  agentId: string;
  workspaceId: string;
  writer: ZipPartWriter;
  source: ConversationSource;
  deps: ConversationPackDeps;
  result: ConversationPackResult;
}): Promise<ManifestEntity> {
  const { conversation, agentId, workspaceId, writer, source, result } = params;
  const sessionKey = importedChatKey(agentId, conversation.source, conversation.sourceId);
  const sessionId = importedSessionId(conversation.source, conversation.sourceId);
  const segment = flowArchiveSegment(sessionKey);
  const chatFolder = sessionKey.split(":").pop() ?? sessionId;

  const attachments: ChatBundleAttachment[] = [];
  const files: ChatAttachmentManifestRef[][] = [];
  for (const [index, message] of conversation.messages.entries()) {
    const refs: ChatAttachmentManifestRef[] = [];
    for (const [fileIndex, file] of (message.files ?? []).entries()) {
      const fileName = storedFileName(file.name ?? file.path.split("/").pop() ?? "file");
      const ref: ChatAttachmentManifestRef = {
        workspaceId,
        path: `uploads/imported/${chatFolder}/${index}-${fileIndex}-${fileName}`,
        fileName: file.name ?? fileName,
        mimeType: file.mimeType ?? mimeFromFilePath(fileName) ?? "application/octet-stream",
        size: 0,
      };
      const archivePath = chatAttachmentArchivePath(segment, ref);
      let outcome: "packed" | "missing" | "unsafe" | "too_large";
      try {
        const packed = await source.withFile(file.path, async (opened) => {
          if (opened.stats.size > CONVERSATION_ATTACHMENT_MAX_BYTES) {
            return "too_large" as const;
          }
          ref.size = opened.stats.size;
          await writer.appendHandle(opened.handle, opened.stats.size, archivePath);
          return "packed" as const;
        });
        outcome = packed ?? "missing";
      } catch {
        // A link, or something that is not a regular file: never followed.
        outcome = "unsafe";
      }
      if (outcome !== "packed") {
        result.leftOut.push({ file: params.name, path: file.path, reason: outcome });
        continue;
      }
      refs.push(ref);
      attachments.push({ ...ref, archivePath });
    }
    files.push(refs);
  }

  const transcript = buildConversationTranscript({
    conversation,
    files,
    sessionId,
    cwd: "/",
    importedAt: params.deps.now(),
    newId: params.deps.newId,
  });
  const transcriptText = `${transcript.lines.join("\n")}\n`;
  const transcriptPath = `chats/${segment}/transcript.jsonl`;
  await writer.append(transcriptPath, transcriptText);

  const title = conversationTitle(conversation);
  const header = JSON.parse(transcript.lines[0] ?? "{}") as ChatBundle["header"];
  const bundle: ChatBundle = {
    bundleVersion: CHAT_BUNDLE_VERSION,
    sessionKey,
    sessionId,
    agentId,
    projectId: conversation.projectId,
    title: title.text,
    titleSource: title.source,
    header,
    catalogue: conversationCatalogue(conversation, transcript),
    runtime: {},
    links: {
      reportsTo: null,
      spawnedBy: null,
      parentSessionKey: null,
      rootSessionKey: null,
      childSessionKeys: [],
      handoffFromSessionKey: null,
    },
    attachments,
    transcript: {
      path: transcriptPath,
      entryLines: transcript.lines.length - 1,
      bytes: Buffer.byteLength(transcriptText),
      redacted: false,
    },
  };
  const buf = Buffer.from(JSON.stringify(bundle, null, 2), "utf-8");
  const path = `chats/${segment}/chat.json`;
  await writer.append(path, buf);

  result.packed.push({
    file: params.name,
    sessionKey,
    title: title.text,
    projectId: conversation.projectId,
    agentId,
    messages: conversation.messages.length,
    files: attachments.length,
  });
  return {
    type: "chat",
    id: sessionKey,
    name: title.text,
    path,
    sha256: sha256Buffer(buf),
    bytes: buf.length,
    deps: [`agent:${agentId}`],
    partNumber: writer.openPartNumber,
    logicalKey: sessionKey,
  };
}
