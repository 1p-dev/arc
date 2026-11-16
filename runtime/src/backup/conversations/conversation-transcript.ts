// A conversation file, as a Player One transcript.
//
// Pure: the caller resolves each file to the attachment it becomes, and hands
// in the generation id, the clock and the entry ids. The result is the JSONL a
// chat bundle carries, header first, which the restore seam copies into place.
//
// What the transcript says, and why (section 04 of the backup-restore plan):
//   - one typed `chat-import` system entry first, naming the source, so the
//     agent that carries the chat on knows the earlier replies were not its own;
//   - the source's replies as ordinary assistant replies carrying the source
//     model's name, so the chat reads and continues like one that changed
//     models, never as team-chat messages; each also names its source
//     (`importedFrom`), so the chat draws it as that product's, not the agent's;
//   - a user message's files as its `<chat-attachments>` manifest, the shape an
//     upload has; an assistant reply's files as `workspace://` links in its text,
//     since an attachment belongs to a user message.

import { createPlayerOneSessionTranscriptHeader } from "../../config/sessions/transcript-header.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
} from "../../sessions/chat-attachment-manifest-codec.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import type { ConversationFile } from "./conversation-file.js";

/** Stamped on an imported reply's `api` and `provider`: no live provider wrote it. */
export const IMPORTED_REPLY_PROVIDER = "imported";

/**
 * On every imported reply: the product that wrote it, as the file names it.
 * The chat draws the reply under that name and logo instead of the agent's.
 * Carried on each reply, not only on the `chat-import` entry, because a long
 * chat's history loads a page at a time and the entry is on the first page.
 */
export type ImportedFrom = { source: string };

export type ConversationTranscriptInput = {
  conversation: ConversationFile;
  /** Per message, in order: the attachments its files became. */
  files: readonly (readonly ChatAttachmentManifestRef[])[];
  sessionId: string;
  cwd: string;
  /** Epoch ms of the import itself. */
  importedAt: number;
  newId: () => string;
};

export type ConversationTranscript = {
  /** JSONL lines, the session header first. */
  lines: string[];
  /** Epoch ms of the first and last message. */
  startedAt: number;
  endedAt: number;
};

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * The marker that opens an attachment manifest, defused in imported text.
 *
 * Imported text is someone else's; left as it is, a message could carry a
 * forged manifest naming any workspace file on this instance, which the chat
 * would draw as an attachment and an agent would open.
 */
const MANIFEST_MARKER = /<(\/?)chat-attachments>/gi;

export function defuseImportedText(text: string): string {
  return text.replace(MANIFEST_MARKER, "&lt;$1chat-attachments&gt;");
}

/**
 * Times in file order, never going backwards: a message without a time, or
 * with one earlier than the message before it, takes the previous time.
 */
export function messageTimes(conversation: ConversationFile, fallback: number): number[] {
  const created = conversation.createdAt ? Date.parse(conversation.createdAt) : Number.NaN;
  let previous = Number.isFinite(created) ? created : fallback;
  return conversation.messages.map((message) => {
    const parsed = message.at ? Date.parse(message.at) : Number.NaN;
    previous = Number.isFinite(parsed) && parsed >= previous ? parsed : previous;
    return previous;
  });
}

function assistantText(text: string, files: readonly ChatAttachmentManifestRef[]): string {
  const links = files.map((file) => `[${file.fileName}](workspace://${file.workspaceId}/${file.path})`);
  // Defused whole: a file's name is the converter's too, and a link built from it is imported text.
  return defuseImportedText([text, ...links].filter((part) => part.trim().length > 0).join("\n\n"));
}

export function importNoticeText(conversation: ConversationFile, importedAt: number): string {
  const day = new Date(importedAt).toISOString().slice(0, 10);
  return (
    `This chat was imported from ${conversation.source} on ${day}. ` +
    `The replies before this point were written by ${conversation.source}, not by you; ` +
    "carry the conversation on from here."
  );
}

export function buildConversationTranscript(input: ConversationTranscriptInput): ConversationTranscript {
  const { conversation } = input;
  const times = messageTimes(conversation, input.importedAt);
  const startedAt = times[0] ?? input.importedAt;
  const endedAt = times[times.length - 1] ?? startedAt;

  const header = createPlayerOneSessionTranscriptHeader({
    sessionId: input.sessionId,
    cwd: input.cwd,
    timestamp: new Date(startedAt).toISOString(),
  });
  const lines = [JSON.stringify(header)];

  let parentId: string | null = null;
  const append = (message: unknown, at: number): void => {
    const id = input.newId();
    lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: new Date(at).toISOString(), message }));
    parentId = id;
  };

  const models = [...new Set(conversation.messages.flatMap((message) => (message.model ? [message.model] : [])))];
  append(
    buildSystemEntryMessage({
      type: "chat-import",
      text: importNoticeText(conversation, input.importedAt),
      data: { source: conversation.source, sourceId: conversation.sourceId, models, importedAt: input.importedAt },
      now: startedAt,
    }),
    startedAt,
  );

  conversation.messages.forEach((message, index) => {
    const at = times[index] ?? endedAt;
    const files = input.files[index] ?? [];
    if (message.role === "user") {
      append(
        {
          role: "user",
          content: appendAttachmentManifestToText(defuseImportedText(message.text), files),
          timestamp: at,
        },
        at,
      );
      return;
    }
    append(
      {
        role: "assistant",
        // pi's contract: an assistant reply carries content blocks
        // (canonicalizeAssistantContent throws on a bare string at compaction).
        content: [{ type: "text", text: assistantText(message.text, files) }],
        api: IMPORTED_REPLY_PROVIDER,
        provider: IMPORTED_REPLY_PROVIDER,
        model: message.model ?? conversation.source,
        usage: ZERO_USAGE,
        stopReason: "stop",
        timestamp: at,
        importedFrom: { source: conversation.source } satisfies ImportedFrom,
      },
      at,
    );
  });

  return { lines, startedAt, endedAt };
}
