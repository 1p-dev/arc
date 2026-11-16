// The conversation file: the one shape an agent writes when it brings a chat in
// from another assistant (plan: private-repo/1p/plans/backup-restore/sections/04-agent-import-export.md).
//
// The agent reads an export of any kind (ChatGPT, Claude, anything else) and
// writes one of these per conversation; `import_conversations` reads them,
// packs a standard chat archive, and the ordinary import takes over. Keeping the
// agent's half this small is the point: the archive's manifest, checksums,
// bundles and transcript rules stay with the code that owns them.
//
// This module is the boundary. A file is `unknown` until `parseConversationFile`
// accepts it; everything after works on `ConversationFile`. It is pure: the
// reading (bounded, link-safe) is the caller's.

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const CONVERSATION_FILE_FORMAT = "player-one-conversation";
export const CONVERSATION_FILE_VERSION = 1;

/** The largest conversation file read. A long chat with pasted code runs to a few MiB. */
export const CONVERSATION_FILE_MAX_BYTES = 32 * 1024 * 1024;
export const CONVERSATION_MAX_MESSAGES = 20_000;
export const CONVERSATION_MESSAGE_MAX_CHARS = 1_000_000;
export const CONVERSATION_MESSAGE_MAX_FILES = 32;

const ConversationFileRefSchema = Type.Object(
  {
    /** Relative to the folder holding the conversation file; never leaves it. */
    path: Type.String({ minLength: 1, maxLength: 1024 }),
    /** The name to show; defaults to the path's last segment. */
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    mimeType: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);

const ConversationMessageSchema = Type.Object(
  {
    role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
    text: Type.String({ maxLength: CONVERSATION_MESSAGE_MAX_CHARS }),
    /** ISO 8601. Missing: the previous message's time, or the conversation's. */
    at: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    /** The model that wrote an assistant reply, as the source named it ("GPT Luna 6.1"). */
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    files: Type.Optional(Type.Array(ConversationFileRefSchema, { maxItems: CONVERSATION_MESSAGE_MAX_FILES })),
  },
  { additionalProperties: false },
);

export const ConversationFileSchema = Type.Object(
  {
    format: Type.Literal(CONVERSATION_FILE_FORMAT),
    version: Type.Literal(CONVERSATION_FILE_VERSION),
    /** The product it came from, as a person names it: "ChatGPT", "Claude". */
    source: Type.String({ minLength: 1, maxLength: 64 }),
    /** The source's own id for this conversation. With `source`, it names the chat here. */
    sourceId: Type.String({ minLength: 1, maxLength: 256 }),
    title: Type.Optional(Type.String({ maxLength: 512 })),
    /** ISO 8601. */
    createdAt: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    /** A live project on this instance. */
    projectId: Type.String({ minLength: 1, maxLength: 128 }),
    /** The agent that owns the chat here. Defaults to main. */
    agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    messages: Type.Array(ConversationMessageSchema, { minItems: 1, maxItems: CONVERSATION_MAX_MESSAGES }),
  },
  { additionalProperties: false },
);

export type ConversationFile = Static<typeof ConversationFileSchema>;
export type ConversationMessage = Static<typeof ConversationMessageSchema>;
export type ConversationFileRef = Static<typeof ConversationFileRefSchema>;

export type ConversationFileParse = { ok: true; value: ConversationFile } | { ok: false; problems: string[] };

/** At most this many problems are reported, so a broken converter gets a readable answer. */
const MAX_PROBLEMS = 10;

/**
 * Accept a conversation file's text, or say what is wrong with it.
 *
 * Beyond the schema: every time parses, only an assistant reply names a model,
 * and a message says something or carries a file.
 */
export function parseConversationFile(text: string): ConversationFileParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return { ok: false, problems: [`not JSON: ${cause instanceof Error ? cause.message : String(cause)}`] };
  }
  if (!Value.Check(ConversationFileSchema, raw)) {
    const problems: string[] = [];
    for (const error of Value.Errors(ConversationFileSchema, raw)) {
      problems.push(`${error.path || "/"}: ${error.message}`);
      if (problems.length >= MAX_PROBLEMS) {
        break;
      }
    }
    return { ok: false, problems };
  }
  const problems = semanticProblems(raw);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: raw };
}

function semanticProblems(file: ConversationFile): string[] {
  const problems: string[] = [];
  const note = (problem: string): void => {
    if (problems.length < MAX_PROBLEMS) {
      problems.push(problem);
    }
  };
  if (file.createdAt !== undefined && !isIsoTime(file.createdAt)) {
    note("/createdAt: not an ISO 8601 time");
  }
  file.messages.forEach((message, index) => {
    const at = `/messages/${index}`;
    if (message.at !== undefined && !isIsoTime(message.at)) {
      note(`${at}/at: not an ISO 8601 time`);
    }
    if (message.model !== undefined && message.role !== "assistant") {
      note(`${at}/model: only an assistant reply names a model`);
    }
    if (!message.text.trim() && (message.files?.length ?? 0) === 0) {
      note(`${at}: says nothing and carries no file`);
    }
  });
  return problems;
}

function isIsoTime(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
