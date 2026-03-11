/**
 * Persistent chat image storage.
 *
 * Uploads user-attached images to a dedicated workspace so they survive
 * page reloads (the gateway does not persist image data in chat.history).
 * Maintains a localStorage index mapping user message positions to
 * workspace file refs.
 */

import type { GatewayClient } from "@/gateway/client";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChatImageRef {
  workspaceId: string;
  path: string;
  /** MIME type of the stored file. Used to distinguish audio from image refs. */
  mimeType?: string;
}

/** Maps user-message index (position in full message array) to media refs. */
export type ImageRefMap = Record<number, ChatImageRef[]>;

const WORKSPACE_NAME = "Chat Images";
const LS_PREFIX = "chat-images:";
let cachedWorkspaceId: string | null = null;

// ---------------------------------------------------------------------------
// Workspace management
// ---------------------------------------------------------------------------

/** Find or create the "Chat Images" workspace. Caches the ID in memory. */
export async function ensureChatImagesWorkspace(
  gateway: GatewayClient,
): Promise<string> {
  if (cachedWorkspaceId) return cachedWorkspaceId;

  const listRes = await gateway.request("workspace.list");
  if (listRes.ok && Array.isArray(listRes.payload)) {
    const existing = (listRes.payload as { id: string; name: string }[]).find(
      (w) => w.name === WORKSPACE_NAME,
    );
    if (existing) {
      cachedWorkspaceId = existing.id;
      return existing.id;
    }
  }

  const createRes = await gateway.request("workspace.create", {
    name: WORKSPACE_NAME,
    description: "Auto-saved chat images",
  });
  if (!createRes.ok) {
    throw new Error("Failed to create Chat Images workspace");
  }
  const created = createRes.payload as { id: string };
  cachedWorkspaceId = created.id;
  return created.id;
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

function extensionForMime(mime: string): string {
  if (mime.includes("png")) return "png";
  if (mime.includes("gif")) return "gif";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("webm")) return "webm";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp3") || mime.includes("mpeg")) return "mp3";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("mp4")) return "mp4";
  return "jpg";
}

function slugifySessionKey(sessionKey: string): string {
  return sessionKey.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 60);
}

/** Upload a single image to the workspace. Returns a ref for later retrieval. */
export async function uploadChatImage(
  gateway: GatewayClient,
  workspaceId: string,
  sessionKey: string,
  base64: string,
  mimeType: string,
  index: number,
): Promise<ChatImageRef> {
  const slug = slugifySessionKey(sessionKey);
  const ts = Date.now();
  const ext = extensionForMime(mimeType);
  const path = `${slug}/${ts}-${index}.${ext}`;

  const res = await gateway.request("workspace.files.upload", {
    workspaceId,
    path,
    contentBase64: base64,
    overwrite: true,
  });
  if (!res.ok) {
    throw new Error("Failed to upload chat image");
  }
  return { workspaceId, path, mimeType };
}

// ---------------------------------------------------------------------------
// localStorage index
// ---------------------------------------------------------------------------

/**
 * Save image refs for a specific message index.
 * `msgIndex` is the position in the full message array (not just user messages).
 */
export function saveChatImageRefs(
  sessionKey: string,
  msgIndex: number,
  refs: ChatImageRef[],
): void {
  if (refs.length === 0) return;
  try {
    const map = loadChatImageRefMap(sessionKey);
    map[msgIndex] = refs;
    localStorage.setItem(LS_PREFIX + sessionKey, JSON.stringify(map));
  } catch {
    /* quota exceeded -- best effort */
  }
}

/** Load the full message-index-to-refs map for a session. */
export function loadChatImageRefMap(sessionKey: string): ImageRefMap {
  try {
    const raw = localStorage.getItem(LS_PREFIX + sessionKey);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// URL construction
// ---------------------------------------------------------------------------

/** Build a signed HTTP URL for a workspace image. */
export async function buildSignedImageUrl(
  gateway: GatewayClient,
  ref: ChatImageRef,
): Promise<string> {
  const base = gateway.httpBaseUrl;
  if (!base) throw new Error("No HTTP base URL available");

  const u = new URL("/__jobs__/workspace-file", base);
  u.searchParams.set("workspaceId", ref.workspaceId);
  u.searchParams.set("path", ref.path);
  return gateway.signedUrl(u.toString());
}
