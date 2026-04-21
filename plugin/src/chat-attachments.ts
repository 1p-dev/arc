/**
 * Helpers for the `chat.appendMessage` gateway path: locating/creating
 * the target session file, encoding/decoding the attachment manifest
 * embedded in the message text, and transcribing audio attachments via
 * Groq Whisper when a key is configured.
 */

import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as nodePath from "path";
import {
  getStateDir,
  loadSessionStore,
  parseAgentIdFromKey,
  resolveSessionFile,
} from "./tools/debug-utils.js";
import { workspaceGet } from "./tools/workspace-manager.js";

export type ChatAppendRole = "user" | "assistant";

export type ChatAttachmentManifestRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
};

const CHAT_ATTACHMENT_MANIFEST_START = "<chat-attachments>";
const CHAT_ATTACHMENT_MANIFEST_END = "</chat-attachments>";

export function buildAppendedTranscriptMessage(params: {
  role: ChatAppendRole;
  message: string;
  timestamp: number;
  idempotencyKey?: string;
}) {
  return {
    role: params.role,
    content: params.message,
    timestamp: params.timestamp,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  };
}

export async function ensureAppendableSession(sessionKey: string): Promise<{
  agentId: string;
  sessionId: string;
  filePath: string;
  created: boolean;
}> {
  const store = await loadSessionStore();
  const meta = store[sessionKey];
  const agentId =
    (meta as { __agentDir?: string } | undefined)?.__agentDir
    ?? parseAgentIdFromKey(sessionKey)
    ?? "main";
  const created = !meta;
  const sessionId =
    typeof meta?.sessionId === "string" && meta.sessionId.trim().length > 0
      ? meta.sessionId
      : randomUUID();

  let filePath = meta ? await resolveSessionFile(meta, sessionKey) : null;
  const sessionsDir = nodePath.join(getStateDir(), "agents", agentId, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });

  if (!filePath) {
    filePath = nodePath.join(sessionsDir, `${sessionId}.jsonl`);
  }

  try {
    await fs.access(filePath);
  } catch {
    await fs.writeFile(filePath, "", "utf-8");
  }

  const sessionsJsonPath = nodePath.join(sessionsDir, "sessions.json");
  let sessionsJson: Record<string, Record<string, unknown>> = {};
  try {
    const raw = await fs.readFile(sessionsJsonPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      sessionsJson = parsed as Record<string, Record<string, unknown>>;
    }
  } catch {
    // First session for this agent or unreadable store; recreate below.
  }

  const baseEntry = {
    ...((meta && typeof meta === "object") ? meta as Record<string, unknown> : {}),
    ...((sessionsJson[sessionKey] && typeof sessionsJson[sessionKey] === "object")
      ? sessionsJson[sessionKey]
      : {}),
  };
  delete baseEntry.__agentDir;
  sessionsJson[sessionKey] = {
    ...baseEntry,
    sessionId,
    sessionFile: filePath,
    updatedAt: Date.now(),
  };
  await fs.writeFile(sessionsJsonPath, `${JSON.stringify(sessionsJson, null, 2)}\n`, "utf-8");

  return { agentId, sessionId, filePath, created };
}

export function appendAttachmentManifestToText(text: string, refs: readonly ChatAttachmentManifestRef[]): string {
  if (refs.length === 0) return text;
  const manifest = `${CHAT_ATTACHMENT_MANIFEST_START}${JSON.stringify(refs)}${CHAT_ATTACHMENT_MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

export function extractAttachmentManifestFromText(text: string): {
  text: string;
  attachments: ChatAttachmentManifestRef[];
} {
  const attachments: ChatAttachmentManifestRef[] = [];
  let remaining = text;

  while (true) {
    const start = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START);
    const end = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_END);
    if (start === -1 || end === -1 || end < start) break;

    const before = remaining.slice(0, start).replace(/\s+$/, "");
    const after = remaining.slice(end + CHAT_ATTACHMENT_MANIFEST_END.length).replace(/^\s+/, "");
    const body = remaining
      .slice(start + CHAT_ATTACHMENT_MANIFEST_START.length, end)
      .trim();
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const ref = item as Partial<ChatAttachmentManifestRef>;
          if (
            typeof ref.workspaceId === "string"
            && typeof ref.path === "string"
            && typeof ref.fileName === "string"
            && typeof ref.mimeType === "string"
            && typeof ref.size === "number"
          ) {
            attachments.push({
              workspaceId: ref.workspaceId,
              path: ref.path,
              fileName: ref.fileName,
              mimeType: ref.mimeType,
              size: ref.size,
            });
          }
        }
      }
    } catch {
      // Ignore malformed manifests and keep parsing remaining text.
    }
    remaining = [before, after].filter(Boolean).join("\n\n");
  }

  if (attachments.length === 0) return { text, attachments: [] };
  return { text: remaining, attachments };
}

export async function transcribeAudioAttachmentRefs(
  refs: readonly ChatAttachmentManifestRef[],
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
): Promise<string[]> {
  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) return [];

  const transcripts: string[] = [];
  for (const ref of refs) {
    if (!ref.mimeType.startsWith("audio/")) continue;
    try {
      const workspace = await workspaceGet(ref.workspaceId);
      if (!workspace?.localPath) continue;

      const workspaceRoot = nodePath.resolve(workspace.localPath);
      const absolute = nodePath.resolve(workspaceRoot, ref.path);
      const inWorkspace =
        absolute === workspaceRoot
        || absolute.startsWith(`${workspaceRoot}${nodePath.sep}`);
      if (!inWorkspace) {
        logger?.warn?.(`chat.appendMessage: rejected out-of-workspace audio path (${ref.path})`);
        continue;
      }

      const audioBuffer = await fs.readFile(absolute);
      const audioBlob = new Blob([audioBuffer], { type: ref.mimeType || "audio/webm" });
      const form = new FormData();
      form.append("file", audioBlob, ref.fileName || "recording.webm");
      form.append("model", "whisper-large-v3-turbo");

      const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqKey}` },
        body: form,
      });
      if (!response.ok) {
        const errorText = await response.text().catch(() => "unknown");
        logger?.warn?.(
          `chat.appendMessage: audio transcription failed (${response.status}): ${errorText.slice(0, 200)}`,
        );
        continue;
      }

      const payload = (await response.json()) as { text?: string };
      const transcript = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!transcript) continue;
      transcripts.push(transcript);
      logger?.info?.(
        `chat.appendMessage: transcribed audio attachment ${ref.fileName} -> ${transcript.length} chars`,
      );
    } catch (error) {
      logger?.warn?.(`chat.appendMessage: audio transcription error: ${String(error)}`);
    }
  }
  return transcripts;
}
