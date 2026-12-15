import type { GatewayClient } from "@/gateway/client";
import { uploadWorkspaceFileHttp } from "@/lib/chat-attachment-store";
import {
  APP_PORT_KINDS,
  type AppPortError,
  type AppVoiceAttachmentRef,
  type AppVoiceCaptureResult,
} from "./app-frame-protocol";
import { pageHasUserActivation } from "./app-open";
import type { UiRequest } from "./app-session";

/**
 * Host-delegated voice capture over an app's MessagePort (unified inbox step 6).
 *
 * A sandboxed app frame has an opaque origin (`sandbox="allow-scripts allow-downloads"`) and NEVER
 * receives `allow="microphone"` or `allow-same-origin`. When the operator presses the mic button inside
 * an app's composer, the frame sends `{ t: "voiceCapture", id, mode? }` over its MessagePort.
 *
 * Security invariants enforced here on the host page:
 * 1. User activation + frame focus: refused unless `pageHasUserActivation()` AND `frameHasFocus()`.
 *    The host capture bar (`AppVoiceCaptureBar`) also waits for an explicit click on the parent origin
 *    before opening `getUserMedia` or starting live dictation.
 * 2. One capture at a time (page-wide): a shared module-level lock refuses concurrent requests across
 *    every open app view immediately with `already_capturing`.
 * 3. Short cooldown between completed/refused captures (`APP_VOICE_MIN_GAP_MS`) to prevent modal spam.
 * 4. Strict payload parsing: unknown keys (including frame-supplied `workspaceId` or `agentId`) are rejected.
 * 5. Project-scoped uploads: recorded audio is uploaded strictly into a workspace belonging to the
 *    host's `context.projectId` (resolved via `project.get` / `project.links.list` on the page's own
 *    connection), never a workspace id supplied by the frame.
 */

const MAX_ID_CHARS = 128;
const ALLOWED_MODES = new Set(["record", "dictate"]);
const ALLOWED_KEYS = new Set(["t", "id", "mode"]);
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;

export const APP_VOICE_MIN_GAP_MS = 500;

/** Page-wide busy flag so two open app views cannot open the microphone simultaneously. */
let pageCaptureBusy = false;

export type AppVoiceCaptureMode = "record" | "dictate";

export type AppVoiceCaptureAsk = {
  id: string | number;
  mode: AppVoiceCaptureMode;
};

export type AppVoiceCaptureOutcome =
  | { ok: true; result: AppVoiceCaptureResult | null }
  | { ok: false; error: AppPortError };

/** Parse a `{ t: "voiceCapture", id, mode? }` port message strictly. */
export function readVoiceCaptureRequest(data: unknown): { ask: AppVoiceCaptureAsk } | { refuse: { id?: string | number; message: string } } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const msg = data as Record<string, unknown>;
  if (msg.t !== APP_PORT_KINDS.voiceCapture) return null;

  const { id, mode } = msg;
  const idOk =
    (typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS) ||
    (typeof id === "number" && Number.isFinite(id));
  if (!idOk) {
    return { refuse: { message: "Voice capture requires a valid request id." } };
  }
  const answerId = id as string | number;

  for (const key of Object.keys(msg)) {
    if (!ALLOWED_KEYS.has(key)) {
      return { refuse: { id: answerId, message: `Unsupported field on voiceCapture: ${key}.` } };
    }
  }

  let parsedMode: AppVoiceCaptureMode = "record";
  if (mode !== undefined) {
    if (typeof mode !== "string" || !ALLOWED_MODES.has(mode)) {
      return { refuse: { id: answerId, message: "Voice capture mode must be 'record' or 'dictate'." } };
    }
    parsedMode = mode as AppVoiceCaptureMode;
  }

  return {
    ask: {
      id: answerId,
      mode: parsedMode,
    },
  };
}

export type AppVoiceCaptureGateDeps = {
  /** Whether this app's iframe currently holds focus. */
  inFrame: () => boolean;
  /** Whether the page currently has user activation. Defaults to `pageHasUserActivation`. */
  active?: () => boolean;
  /** Perform the host-side capture (returns text, uploaded attachment ref, or null if cancelled). */
  capture: (ask: AppVoiceCaptureAsk) => Promise<AppVoiceCaptureResult | null>;
  now?: () => number;
};

/**
 * Gate host-delegated voice capture calls: requires user activation and frame focus on arrival,
 * permits at most one in-flight capture across the page, and applies a short cooldown between starts.
 */
export function createAppVoiceCaptureGate(
  deps: AppVoiceCaptureGateDeps,
): (ask: AppVoiceCaptureAsk) => Promise<AppVoiceCaptureOutcome> {
  const active = deps.active ?? pageHasUserActivation;
  const now = deps.now ?? Date.now;
  let lastEndedAt = Number.NEGATIVE_INFINITY;

  return async (ask) => {
    if (pageCaptureBusy) {
      return { ok: false, error: { code: "already_capturing", message: "A voice capture is already active." } };
    }
    if (!active() || !deps.inFrame()) {
      return {
        ok: false,
        error: { code: "not_active", message: "Voice capture must be started by clicking the microphone inside the app." },
      };
    }
    if (now() - lastEndedAt < APP_VOICE_MIN_GAP_MS) {
      return { ok: false, error: { code: "too_soon", message: "Wait a moment before starting voice capture again." } };
    }
    pageCaptureBusy = true;
    try {
      const result = await deps.capture(ask);
      return { ok: true, result };
    } catch (err) {
      return {
        ok: false,
        error: { code: "voice_failed", message: err instanceof Error ? err.message : "Voice capture failed." },
      };
    } finally {
      pageCaptureBusy = false;
      lastEndedAt = now();
    }
  };
}

/**
 * Resolve a workspace id strictly belonging to `projectId` on the host's own connection.
 * Fails closed (returns null) if the project does not exist or has no default or linked workspace.
 */
export async function resolveProjectWorkspaceId(uiRequest: UiRequest, projectId: string): Promise<string | null> {
  const trimmed = projectId.trim();
  if (!trimmed) return null;
  try {
    const res = await uiRequest("project.get", { projectId: trimmed });
    const payload = res.ok ? (res.payload as { project?: { defaultWorkspaceId?: unknown }; defaultWorkspaceId?: unknown } | undefined) : null;
    const defaultWs =
      typeof payload?.project?.defaultWorkspaceId === "string"
        ? payload.project.defaultWorkspaceId.trim()
        : typeof payload?.defaultWorkspaceId === "string"
          ? payload.defaultWorkspaceId.trim()
          : "";
    if (defaultWs) return defaultWs;
  } catch {
    /* fall through to project links */
  }
  try {
    const linked = await uiRequest("project.links.list", { projectId: trimmed, entityType: "workspace" });
    const links = linked.ok ? (linked.payload as { links?: Array<{ entityId?: unknown }> } | undefined)?.links : null;
    if (Array.isArray(links)) {
      for (const link of links) {
        if (typeof link?.entityId === "string" && link.entityId.trim()) {
          return link.entityId.trim();
        }
      }
    }
  } catch {
    /* fail closed */
  }
  return null;
}

function buildVoiceNotePath(ext: string, now: Date): { fileName: string; path: string } {
  const year = now.getFullYear();
  const month = MONTHS[now.getMonth()] ?? "unk";
  const day = String(now.getDate()).padStart(2, "0");
  const stamp = `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}-${Math.floor(Math.random() * 10000)
    .toString()
    .padStart(4, "0")}`;
  const fileName = `voice-note-${stamp}.${ext}`;
  return { fileName, path: `attachments/${year}/${month}/${day}/${fileName}` };
}

/** Upload a host-recorded audio blob into the app's context project workspace. */
export async function uploadProjectVoiceBlob(
  gateway: GatewayClient,
  projectId: string,
  blob: Blob,
  mimeType: string,
  now: Date = new Date(),
): Promise<AppVoiceAttachmentRef> {
  const workspaceId = await resolveProjectWorkspaceId((method, params) => gateway.request(method, params), projectId);
  if (!workspaceId) {
    throw new Error("No project workspace is available to store the voice note.");
  }
  const cleanMime = mimeType.trim() || blob.type || "audio/webm";
  const ext = cleanMime.includes("mp4") || cleanMime.includes("m4a") ? "m4a" : cleanMime.includes("ogg") ? "ogg" : "webm";
  const { fileName, path } = buildVoiceNotePath(ext, now);
  await uploadWorkspaceFileHttp(gateway, {
    target: { type: "workspace", workspaceId, path, overwrite: false },
    file: blob,
  });
  return {
    workspaceId,
    path,
    fileName,
    mimeType: cleanMime,
    size: blob.size,
    origin: "voice-recorder",
  };
}
