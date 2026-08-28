/**
 * Helpers for the `chat.appendMessage` gateway path: locating/creating
 * the target session file, encoding/decoding the attachment manifest
 * embedded in the message text, and transcribing audio attachments through
 * EasyClaw's shared media-understanding service.
 */

import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as nodePath from "path";
import {
  createEasySessionTranscriptHeader,
  CURRENT_EASY_SESSION_VERSION,
} from "openclaw/plugin-sdk/session-transcript";
import { getStateDir } from "openclaw/plugin-sdk/easy-paths";
import { loadSessionMeta, parseAgentIdFromKey, resolveSessionFile } from "openclaw/plugin-sdk/easy-session-files";
import { workspaceGet } from "./tools/workspace-manager.js";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";
import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import { transcribeAudioFileWithProvider } from "openclaw/plugin-sdk/media-understanding-runtime";
import { requireWorkspaceFileAccess } from "./workspace-access.js";

export type ChatAppendRole = "user" | "assistant";

export type ChatAttachmentManifestRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  origin?: "voice-recorder";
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
  easySessionVersion?: number;
}> {
  const rawAgentId = parseAgentIdFromKey(sessionKey) ?? "main";
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawAgentId)) {
    throw new Error("Invalid append session agent id");
  }
  const agentId = rawAgentId.toLowerCase();
  const loadedMeta = await loadSessionMeta(sessionKey);
  const loadedAgentDir = (loadedMeta as { __agentDir?: string } | undefined)?.__agentDir;
  // The key determines the storage principal. A legacy scan may find the same
  // key in a stale/deleted agent directory; that metadata cannot redirect an
  // append into a different namespace.
  const meta =
    !loadedAgentDir || loadedAgentDir.trim().toLowerCase() === agentId ? loadedMeta : undefined;
  const proposedSessionId =
    typeof meta?.sessionId === "string" && meta.sessionId.trim().length > 0
      ? meta.sessionId
      : randomUUID();
  const sessionsDir = nodePath.join(getStateDir(), "agents", agentId, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });

  // Resolve identity and version inside the point-write lock. A creator that
  // won after our initial point read is authoritative; never replace its id or
  // version with the speculative values above.
  let created = false;
  const storePath = nodePath.join(sessionsDir, "sessions.json");
  const stored = await SessionStore.mutate(storePath, sessionKey, (existing) => {
    const source = existing ?? meta;
    created = !source;
    const base: Record<string, unknown> =
      source && typeof source === "object" ? { ...(source as Record<string, unknown>) } : {};
    delete base.__agentDir;
    const authoritativeSessionId =
      typeof base.sessionId === "string" && base.sessionId.trim().length > 0
        ? base.sessionId
        : proposedSessionId;
    base.sessionId = authoritativeSessionId;
    if (created) base.easySessionVersion = CURRENT_EASY_SESSION_VERSION;
    if (typeof base.sessionFile !== "string" || base.sessionFile.trim().length === 0) {
      base.sessionFile = nodePath.join(sessionsDir, `${authoritativeSessionId}.jsonl`);
    }
    base.updatedAt = Date.now();
    return base as never;
  });
  if (!stored || typeof stored.sessionId !== "string" || !stored.sessionId.trim()) {
    throw new Error("SessionStore did not return an appendable session entry");
  }

  const sessionId = stored.sessionId;
  const easySessionVersion =
    typeof stored.easySessionVersion === "number" ? stored.easySessionVersion : undefined;
  const resolutionMeta = { ...stored, __agentDir: agentId };
  let filePath = await resolveSessionFile(resolutionMeta, sessionKey);
  if (!filePath) filePath = nodePath.join(sessionsDir, `${sessionId}.jsonl`);

  try {
    await fs.access(filePath);
  } catch {
    const initialContents = easySessionVersion === CURRENT_EASY_SESSION_VERSION
      ? `${JSON.stringify(createEasySessionTranscriptHeader({ sessionId }))}\n`
      : "";
    try {
      await fs.writeFile(filePath, initialContents, { encoding: "utf-8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  return { agentId, sessionId, filePath, created, easySessionVersion };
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
              ...(ref.origin === "voice-recorder" ? { origin: ref.origin } : {}),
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

export async function requireChatAttachmentRefsAccess(
  refs: readonly ChatAttachmentManifestRef[],
  options: { agentId: string; sessionKey: string },
): Promise<void> {
  for (const ref of refs) {
    await requireWorkspaceFileAccess(
      ref.workspaceId,
      undefined,
      ref.path,
      { agentId: options.agentId, sessionKey: options.sessionKey },
      "use",
    );
  }
}

export async function transcribeAudioAttachmentRefs(
  refs: readonly ChatAttachmentManifestRef[],
  options: {
    config: Parameters<typeof transcribeAudioFileWithProvider>[0]["cfg"];
    agentId: string;
    logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  },
): Promise<string[]> {
  const transcripts: string[] = [];
  let agentDir: string | undefined;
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
        options.logger?.warn?.(`chat.appendMessage: rejected out-of-workspace audio path (${ref.path})`);
        continue;
      }

      agentDir ??= resolveAgentDir(options.config, options.agentId);
      const result = await transcribeAudioFileWithProvider({
        filePath: absolute,
        cfg: options.config,
        agentDir,
        mime: ref.mimeType || "audio/webm",
        provider: "groq",
        model: "whisper-large-v3-turbo",
      });
      const transcript = result.text?.trim() ?? "";
      if (!transcript) continue;
      transcripts.push(transcript);
      options.logger?.info?.(
        `chat.appendMessage: transcribed audio attachment ${ref.fileName} -> ${transcript.length} chars`,
      );
    } catch (error) {
      options.logger?.warn?.(`chat.appendMessage: audio transcription error: ${String(error)}`);
    }
  }
  return transcripts;
}
