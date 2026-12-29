import type { GatewayClient } from "@/gateway/client";
import { findWorkspace } from "@/gateway/workspaceLookup";
import mime from "mime";

const MANIFEST_START = "<chat-attachments>";
const MANIFEST_END = "</chat-attachments>";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;
export const MAX_CHAT_ATTACHMENT_BYTES = 4_000_000_000;

/** A taken folder is a one in four billion chance, or a resumed upload whose place was filled meanwhile. */
const MAX_PATH_ATTEMPTS = 5;

const agentWorkspaceIdCache = new Map<string, string>();

/** Before asking again for a workspace that isn't there: a runtime that just started may still be registering them. */
const WORKSPACE_LOOK_AGAIN_MS = 3_000;
/** How long after its start a runtime may still be at it. Then the page asks up to ten times instead of once more. */
const RUNTIME_STARTING_MS = 60_000;
const LOOKS_WHILE_STARTING = 10;

/** A restart brings it back: each start registers a workspace for every agent with a folder in its settings. */
const NO_WORKSPACE_MESSAGE =
  "The file wasn't sent: this agent has no workspace to keep files in. To set it up again, choose Restart runtime in Admin > Runtime.";

export interface ChatAttachmentRef {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  /** Transport marker for microphone recordings. The attachment skill ignores
   *  these once the recording has been transcribed into the user turn. */
  origin?: "voice-recorder";
}

interface UploadProgressInfo {
  loaded: number;
  total: number;
}

/** Where a resumable upload is up to on the server; enough to resume it after a break. */
export interface UploadCheckpoint {
  uploadId: string;
  receivedBytes: number;
  totalBytes: number;
  completed?: boolean;
  size?: number;
}

export interface ChatAttachmentUploadCheckpoint extends UploadCheckpoint {
  workspaceId: string;
  path: string;
}

/**
 * Where a chunked upload lands: a file in a workspace (chat attachments), or a
 * backup part staged for an import (`backup.import.create` gives the id; the
 * file name is the part's canonical name, which the upload allow-list checks).
 */
export type WorkspaceUploadTarget =
  | { type: "workspace"; workspaceId: string; path: string; overwrite: boolean }
  | { type: "backup-import"; importId: string; filename: string };

interface UploadSessionStartResult {
  uploadId: string;
  receivedBytes: number;
  totalBytes: number;
  /** Error message returned by the upload endpoint on failure. */
  message?: string;
}

interface UploadSessionStatusResult {
  uploadId: string;
  receivedBytes: number;
  totalBytes: number;
  completed?: boolean;
  size?: number;
  /** Error message returned by the upload endpoint on failure. */
  message?: string;
}

interface UploadSessionChunkResult {
  uploadId: string;
  receivedBytes: number;
  totalBytes: number;
  done: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

function normaliseMimeType(mimeType: string | undefined, fileName: string): string {
  if (mimeType && mimeType.trim()) return mimeType.trim().toLowerCase();
  return mime.getType(fileName) ?? "application/octet-stream";
}

function sanitiseFileName(fileName: string): string {
  const trimmed = fileName.trim();
  const cleaned = trimmed
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\.+$/, "")
    .trim();
  return cleaned || "attachment";
}

/** Eight random hex characters. Not `crypto.randomUUID`, which a page opened over plain http doesn't have. */
function randomFolderName(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Where an attachment is stored: in a random folder of its own, so the first try is free. Pasted pictures are all
 * called image.png, and trying "image (2).png" and so on cost a refused request for each one already there.
 *
 * The random part is a folder, never part of the name: the file viewer and its downloads show the stored name, and the
 * runtime has rules that go by a file's name. The runtime knows this folder by its shape (`webUploadOwnFolder` in
 * `runtime/src/sessions/inbound-media-dir.ts`), so keep the two in step.
 */
function buildRelativePath(fileName: string, now: Date): string {
  const year = now.getFullYear();
  const month = MONTHS[now.getMonth()] ?? "unk";
  const day = String(now.getDate()).padStart(2, "0");
  return `attachments/${year}/${month}/${day}/${randomFolderName()}/${sanitiseFileName(fileName)}`;
}

function isWorkspaceExistsError(payload: unknown): boolean {
  if (payload instanceof Error) {
    return payload.message.includes("workspace_file_exists");
  }
  const text = JSON.stringify(payload ?? "");
  return text.includes("workspace_file_exists");
}

/** The upload endpoint's answer for a workspace that was deleted. */
function isWorkspaceGoneError(error: unknown): boolean {
  return error instanceof Error && error.message === "Workspace not found";
}

export async function resolveAgentWorkspaceId(
  gateway: GatewayClient,
  agentId: string,
  signal?: AbortSignal,
): Promise<string> {
  const cached = agentWorkspaceIdCache.get(agentId);
  if (cached) return cached;

  const lookup = { agentId, kind: "agent" } as const;
  let match = await findWorkspace(gateway, lookup);
  const bootedAtMs = gateway.snapshot?.bootedAtMs ?? 0;
  const looksLeft = Date.now() - bootedAtMs < RUNTIME_STARTING_MS ? LOOKS_WHILE_STARTING : 1;
  for (let look = 0; !match && look < looksLeft; look += 1) {
    await waitUnlessAborted(WORKSPACE_LOOK_AGAIN_MS, signal);
    match = await findWorkspace(gateway, lookup);
  }
  if (!match) throw new Error(NO_WORKSPACE_MESSAGE);

  agentWorkspaceIdCache.set(agentId, match.id);
  return match.id;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const commaIdx = dataUrl.indexOf(",");
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

interface ChatAttachmentUpload {
  fileName: string;
  mimeType?: string;
  file: Blob;
  now?: Date;
  onProgress?: (info: UploadProgressInfo) => void;
  signal?: AbortSignal;
  checkpoint?: ChatAttachmentUploadCheckpoint;
  onCheckpoint?: (checkpoint: ChatAttachmentUploadCheckpoint) => void | Promise<void>;
  /** Keep the server-side upload session so a durable local job can resume it. */
  preserveSessionOnAbort?: boolean;
}

export async function uploadChatAttachment(
  gateway: GatewayClient,
  agentId: string,
  attachment: ChatAttachmentUpload,
): Promise<ChatAttachmentRef> {
  const workspaceId = await resolveAgentWorkspaceId(gateway, agentId, attachment.signal);
  try {
    return await storeInWorkspace(gateway, workspaceId, attachment);
  } catch (error) {
    if (!isWorkspaceGoneError(error)) throw error;
    // Deleted since this page looked it up: forget it, and use the one the agent has now, if any.
    agentWorkspaceIdCache.delete(agentId);
    return await storeInWorkspace(
      gateway,
      await resolveAgentWorkspaceId(gateway, agentId, attachment.signal),
      attachment,
    );
  }
}

async function storeInWorkspace(
  gateway: GatewayClient,
  workspaceId: string,
  attachment: ChatAttachmentUpload,
): Promise<ChatAttachmentRef> {
  const now = attachment.now ?? new Date();
  const mimeType = normaliseMimeType(attachment.mimeType, attachment.fileName);
  const fileSize = attachment.file.size;

  if (fileSize > MAX_CHAT_ATTACHMENT_BYTES) {
    throw new Error(`Attachment exceeds the ${formatBytes(MAX_CHAT_ATTACHMENT_BYTES)} upload limit.`);
  }

  const checkpoint =
    attachment.checkpoint?.workspaceId === workspaceId &&
    attachment.checkpoint.totalBytes === fileSize
      ? attachment.checkpoint
      : undefined;

  for (let attempt = 0; attempt < MAX_PATH_ATTEMPTS; attempt += 1) {
    const path = attempt === 0 && checkpoint ? checkpoint.path : buildRelativePath(attachment.fileName, now);
    try {
      const onCheckpoint = attachment.onCheckpoint;
      const payload = await uploadWorkspaceFileHttp(gateway, {
        target: { type: "workspace", workspaceId, path, overwrite: false },
        file: attachment.file,
        onProgress: attachment.onProgress,
        signal: attachment.signal,
        checkpoint: attempt === 0 ? checkpoint : undefined,
        onCheckpoint: onCheckpoint ? (next) => onCheckpoint({ ...next, workspaceId, path }) : undefined,
        preserveSessionOnAbort: attachment.preserveSessionOnAbort,
      });
      return {
        workspaceId,
        path,
        fileName: sanitiseFileName(attachment.fileName),
        mimeType,
        size: payload.size ?? fileSize,
      };
    } catch (error) {
      if (isWorkspaceExistsError(error)) {
        continue;
      }
      throw error;
    }
  }

  throw new Error(`Failed to create a unique attachment path for ${attachment.fileName}`);
}

/**
 * Wait for the runtime to reach "connected" status (up to ~10 s).
 * Resolves immediately if already connected; rejects on abort or timeout.
 */
function waitForGatewayConnection(
  gateway: GatewayClient,
  signal?: AbortSignal,
  timeoutMs = 10_000,
): Promise<void> {
  if (gateway.httpBaseUrl && gateway.token) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Runtime connection timed out — cannot upload attachments."));
    }, timeoutMs);

    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };

    const unsub = gateway.onStatus((status) => {
      if (status === "connected" && gateway.httpBaseUrl && gateway.token) {
        cleanup();
        resolve();
      }
    });

    function cleanup() {
      clearTimeout(timer);
      unsub();
      signal?.removeEventListener("abort", onAbort);
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The chunked, resumable upload behind chat attachments and backup restores:
 * 8 MiB chunks, retried from the server's own count after a break, resumed
 * from a checkpoint after a reload, cancelled on the server when aborted
 * (unless `preserveSessionOnAbort`, which a pause uses).
 */
export async function uploadWorkspaceFileHttp(
  gateway: GatewayClient,
  input: {
    target: WorkspaceUploadTarget;
    file: Blob;
    onProgress?: (info: UploadProgressInfo) => void;
    signal?: AbortSignal;
    checkpoint?: UploadCheckpoint;
    onCheckpoint?: (checkpoint: UploadCheckpoint) => void | Promise<void>;
    preserveSessionOnAbort?: boolean;
  },
): Promise<{ size?: number }> {
  await waitForGatewayConnection(gateway, input.signal);
  const base = gateway.httpBaseUrl;
  const token = gateway.token;
  if (!base || !token) {
    throw new Error("Runtime not connected — cannot upload attachments.");
  }

  let uploadId = input.checkpoint?.uploadId;
  let acknowledgedBytes = 0;
  if (uploadId) {
    const status = await getUploadStatus(base, token, uploadId, input.signal);
    if (
      status &&
      status.totalBytes === input.file.size &&
      status.receivedBytes >= 0 &&
      status.receivedBytes <= input.file.size
    ) {
      acknowledgedBytes = status.receivedBytes;
      await input.onCheckpoint?.({
        uploadId,
        receivedBytes: acknowledgedBytes,
        totalBytes: input.file.size,
        completed: status.completed,
        size: status.size,
      });
      input.onProgress?.({ loaded: acknowledgedBytes, total: input.file.size });
      if (status.completed) {
        return { size: status.size ?? input.file.size };
      }
    } else {
      uploadId = undefined;
    }
  }

  if (!uploadId) {
    const startUrl = new URL("/__jobs__/workspace-upload/start", base);
    const startRes = await fetch(startUrl.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: input.signal,
      body: JSON.stringify(
        input.target.type === "workspace"
          ? {
              workspaceId: input.target.workspaceId,
              path: input.target.path,
              totalBytes: input.file.size,
              overwrite: input.target.overwrite,
            }
          : {
              totalBytes: input.file.size,
              target: { type: "backup-import", importId: input.target.importId, filename: input.target.filename },
            },
      ),
    });
    const startPayload = await parseUploadJson<UploadSessionStartResult>(startRes);
    if (!startRes.ok || !startPayload?.uploadId) {
      throw new Error(startPayload?.message ?? "Failed to start upload");
    }
    uploadId = startPayload.uploadId;
    acknowledgedBytes = startPayload.receivedBytes;
    await input.onCheckpoint?.({
      uploadId,
      receivedBytes: acknowledgedBytes,
      totalBytes: input.file.size,
    });
  }

  const chunkSize = 8 * 1024 * 1024;
  let retryCount = 0;
  try {
    while (acknowledgedBytes < input.file.size) {
      throwIfAborted(input.signal);
      const end = Math.min(acknowledgedBytes + chunkSize, input.file.size);
      const chunk = input.file.slice(acknowledgedBytes, end);

      try {
        const chunkPayload = await putUploadChunk(base, token, {
          uploadId,
          offset: acknowledgedBytes,
          chunk,
          totalBytes: input.file.size,
          baseBytes: acknowledgedBytes,
          onProgress: input.onProgress,
          signal: input.signal,
        });
        acknowledgedBytes = chunkPayload.receivedBytes;
        retryCount = 0;
        await input.onCheckpoint?.({
          uploadId,
          receivedBytes: acknowledgedBytes,
          totalBytes: input.file.size,
        });
        input.onProgress?.({ loaded: acknowledgedBytes, total: input.file.size });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        const status = await getUploadStatus(base, token, uploadId, input.signal);
        if (!status) throw error;
        if (status.receivedBytes < acknowledgedBytes) throw error;
        if (status.receivedBytes === acknowledgedBytes) {
          retryCount += 1;
          if (retryCount > 3) throw error;
        } else {
          retryCount = 0;
        }
        acknowledgedBytes = status.receivedBytes;
        await input.onCheckpoint?.({
          uploadId,
          receivedBytes: acknowledgedBytes,
          totalBytes: input.file.size,
          completed: status.completed,
          size: status.size,
        });
        if (status.completed) {
          return { size: status.size ?? input.file.size };
        }
        input.onProgress?.({ loaded: acknowledgedBytes, total: input.file.size });
      }
    }

    const completeUrl = new URL("/__jobs__/workspace-upload/complete", base);
    const completeRes = await fetch(completeUrl.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: input.signal,
      body: JSON.stringify({ uploadId }),
    });
    const completePayload = await parseUploadJson<{ size?: number; message?: string }>(completeRes);
    if (!completeRes.ok) {
      throw new Error(completePayload?.message ?? "Failed to complete upload");
    }
    await input.onCheckpoint?.({
      uploadId,
      receivedBytes: input.file.size,
      totalBytes: input.file.size,
      completed: true,
      size: completePayload?.size ?? input.file.size,
    });
    input.onProgress?.({ loaded: input.file.size, total: input.file.size });
    return completePayload ?? {};
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "AbortError" &&
      !input.preserveSessionOnAbort
    ) {
      await cancelUploadSession(base, token, uploadId);
    }
    throw error;
  }
}

async function getUploadStatus(base: string, token: string, uploadId: string, signal?: AbortSignal): Promise<UploadSessionStatusResult | null> {
  const statusUrl = new URL("/__jobs__/workspace-upload/status", base);
  statusUrl.searchParams.set("uploadId", uploadId);
  const res = await fetch(statusUrl.toString(), {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!res.ok) return null;
  return await parseUploadJson<UploadSessionStatusResult>(res);
}

async function putUploadChunk(
  base: string,
  token: string,
  input: {
    uploadId: string;
    offset: number;
    chunk: Blob;
    totalBytes: number;
    baseBytes: number;
    onProgress?: (info: UploadProgressInfo) => void;
    signal?: AbortSignal;
  },
): Promise<UploadSessionChunkResult> {
  const chunkUrl = new URL("/__jobs__/workspace-upload/chunk", base);
  chunkUrl.searchParams.set("uploadId", input.uploadId);
  chunkUrl.searchParams.set("offset", String(input.offset));

  return await new Promise<UploadSessionChunkResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const handleAbort = () => {
      xhr.abort();
      reject(createAbortError());
    };
    if (input.signal?.aborted) {
      reject(createAbortError());
      return;
    }
    input.signal?.addEventListener("abort", handleAbort, { once: true });
    xhr.open("PUT", chunkUrl.toString(), true);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.responseType = "text";
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      input.onProgress?.({
        loaded: Math.min(input.baseBytes + event.loaded, input.totalBytes),
        total: input.totalBytes,
      });
    };
    xhr.onerror = () => {
      input.signal?.removeEventListener("abort", handleAbort);
      reject(new Error("Upload chunk failed"));
    };
    xhr.onabort = () => {
      input.signal?.removeEventListener("abort", handleAbort);
      reject(createAbortError());
    };
    xhr.onload = () => {
      input.signal?.removeEventListener("abort", handleAbort);
      const payload = safeJsonParse<UploadSessionChunkResult & { message?: string }>(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300 && payload) {
        resolve(payload);
        return;
      }
      reject(new Error(payload?.message ?? `Upload chunk failed (${xhr.status})`));
    };
    xhr.send(input.chunk);
  });
}

function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function createAbortError(): Error {
  const error = new Error("Upload cancelled");
  error.name = "AbortError";
  return error;
}

async function parseUploadJson<T extends { message?: string }>(res: Response): Promise<T | null> {
  const text = await res.text();
  return safeJsonParse<T>(text);
}

async function cancelUploadSession(base: string, token: string, uploadId: string): Promise<void> {
  const cancelUrl = new URL("/__jobs__/workspace-upload/cancel", base);
  try {
    await fetch(cancelUrl.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ uploadId }),
      keepalive: true,
    });
  } catch {
    // Best-effort cleanup only.
  }
}

function safeJsonParse<T>(text: string): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function describeChatAttachmentUploadError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "workspace_upload_too_large" || message.includes("exceeds the")) {
    return `Attachment exceeds the ${formatBytes(MAX_CHAT_ATTACHMENT_BYTES)} upload limit.`;
  }
  if (message === "payload_too_large") {
    return "Upload chunk was rejected by the server.";
  }
  // The AgentRuntimeProvider funnels both upload AND sendMessage errors
  // through this function. A bare "unauthorized" / 401 here almost always
  // means the upstream LLM provider rejected the chat call (rotated key,
  // quota, model retired), not that the local upload failed. Surface
  // something the operator can act on instead of the raw token.
  if (/^\s*(unauthorized|401|forbidden|403)\s*$/i.test(message) || /\b(401|403)\b\s*[:-]/.test(message)) {
    return "The model provider rejected the request (auth failed). Check your provider credentials in Admin → Accounts & Pools, or try a different model.";
  }
  // A dropped connection arrives as the fetch layer's own wording -- "Failed
  // to fetch", "NetworkError when attempting to fetch resource", "Load
  // failed" -- which must not reach the person verbatim (#537). Say what happened and
  // what to do, and mention the draft, because the message is put back there.
  if (
    /failed to fetch|networkerror|network request failed|load failed|err_internet_disconnected/i
      .test(message)
    || (typeof navigator !== "undefined" && navigator.onLine === false)
  ) {
    return "Could not upload the attachment -- the connection dropped. Your message is back in the draft; send it again when you are back online.";
  }
  return message || "Failed to upload attachment.";
}

export async function buildSignedWorkspaceFileUrl(
  gateway: GatewayClient,
  ref: Pick<ChatAttachmentRef, "workspaceId" | "path">,
  options?: {
    download?: boolean;
    fileName?: string;
  },
): Promise<string> {
  const base = gateway.httpBaseUrl;
  if (!base) throw new Error("No HTTP base URL available");

  const u = new URL("/__jobs__/workspace-file", base);
  u.searchParams.set("workspaceId", ref.workspaceId);
  u.searchParams.set("path", ref.path);
  if (options?.download) {
    u.searchParams.set("download", "1");
    if (options.fileName) {
      u.searchParams.set("filename", sanitiseFileName(options.fileName));
    }
  }
  return gateway.signedUrl(u.toString());
}

/**
 * A signed URL for a file in the runtime's media store (`/__jobs__/media-file`),
 * named by its absolute media-store path. The route serves only files under the
 * store and checks that on every request; this only builds and signs the link.
 * Used for the files an older channel message names in its stored media note,
 * which never reached a workspace.
 */
export async function buildSignedMediaFileUrl(gateway: GatewayClient, mediaPath: string): Promise<string> {
  const base = gateway.httpBaseUrl;
  if (!base) throw new Error("No HTTP base URL available");
  const u = new URL("/__jobs__/media-file", base);
  u.searchParams.set("path", mediaPath);
  return gateway.signedUrl(u.toString());
}

/**
 * Which attachments belong in a turn's `<chat-attachments>` manifest.
 *
 * "Uploaded" is the test, and `workspaceId` + `path` is what establishes it:
 * only an uploaded attachment has a reference the agent can open. Origin is
 * NOT the test. Filtering on `origin === "voice-recorder"` is what made a voice
 * note ship a manifest listing only its recording while the draft's files sat
 * uploaded in the workspace, unmentioned (#536) -- and nothing errored, because
 * the attachments array still carried them.
 *
 * `origin` is preserved or omitted rather than defaulted: it is the literal
 * "voice-recorder" in every declaration, and each consumer tests for exactly
 * that and treats anything else as absent, which is what a text-path
 * attachment carries today.
 */
export function buildAttachmentManifestRefs(
  attachments: ReadonlyArray<{
    workspaceId?: string;
    path?: string;
    fileName?: string;
    mimeType: string;
    size?: number;
    origin?: "voice-recorder";
  }>,
): ChatAttachmentRef[] {
  return attachments
    .filter((attachment) => attachment.workspaceId && attachment.path)
    .map((attachment) => ({
      workspaceId: attachment.workspaceId!,
      path: attachment.path!,
      fileName:
        attachment.fileName
        ?? (attachment.origin === "voice-recorder" ? "recording.webm" : "attachment"),
      mimeType: attachment.mimeType,
      size: attachment.size ?? 0,
      ...(attachment.origin === "voice-recorder" ? { origin: attachment.origin } : {}),
    }));
}

export function appendAttachmentManifest(
  text: string,
  refs: readonly ChatAttachmentRef[],
): string {
  if (refs.length === 0) return text;
  const manifest = `${MANIFEST_START}${JSON.stringify(refs)}${MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

export function extractAttachmentManifest(text: string): {
  text: string;
  attachments: ChatAttachmentRef[];
} {
  const allAttachments: ChatAttachmentRef[] = [];
  let remaining = text;

  // Extract all <chat-attachments> manifests (there may be multiple)
  while (true) {
    const start = remaining.indexOf(MANIFEST_START);
    const end = remaining.indexOf(MANIFEST_END);
    if (start === -1 || end === -1 || end < start) break;

    const before = remaining.slice(0, start).replace(/\s+$/, "");
    const after = remaining.slice(end + MANIFEST_END.length).replace(/^\s+/, "");
    const body = remaining.slice(start + MANIFEST_START.length, end).trim();

    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const ref = entry as Partial<ChatAttachmentRef>;
          if (
            typeof ref.workspaceId === "string" &&
            typeof ref.path === "string" &&
            typeof ref.fileName === "string" &&
            typeof ref.mimeType === "string" &&
            typeof ref.size === "number"
          ) {
            allAttachments.push({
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
      // Skip malformed manifest, keep going
    }

    remaining = [before, after].filter(Boolean).join("\n\n");
  }

  if (allAttachments.length === 0) return { text, attachments: [] };
  return { text: remaining, attachments: allAttachments };
}
