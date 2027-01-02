// Client types and pure helpers for the server-held chat composer queue (T-1214).

export interface ServerQueueAttachment {
  mimeType: string;
  content?: string;
  localVoiceJobId?: string;
  fileName?: string;
  workspaceId?: string;
  path?: string;
  size?: number;
  url?: string;
  origin?: "voice-recorder";
}

export const LEGACY_CHAT_QUEUE_STORAGE_PREFIX = "player-one:chat-queue:";

export type QueuePauseReason = "user" | "error";

export type ComposerQueueWaitReason = "other_chat" | "after_reply";

export type ServerComposerQueueItemState =
  | "queued"
  | "preprocessing"
  | "delivering"
  | "steered"
  | "next_turn"
  | "read"
  | "paused"
  | "failed"
  | "applying";

const VALID_ITEM_STATES = new Set<ServerComposerQueueItemState>([
  "queued",
  "preprocessing",
  "delivering",
  "steered",
  "next_turn",
  "read",
  "paused",
  "failed",
  "applying",
]);

export interface ServerComposerQueueItem {
  deliveryId: string;
  idempotencyKey: string;
  kind: "message" | "session-settings";
  state: ServerComposerQueueItemState;
  text?: string;
  displayText?: string;
  attachments?: ServerQueueAttachment[];
  patch?: Record<string, unknown>;
  processingKind?: "audio";
  steerRejectReason?: string;
  /** It can't join the running reply (a command, inline file data, picks, a card's answer): it runs as a turn of its own. */
  ownTurn?: true;
  /** Beside `ownTurn`: this message's own reply has started, so the running reply is its own. */
  ownTurnStarted?: true;
  /** Why this message waits on a command-line backend (`other_chat` or `after_reply`). */
  waitReason?: ComposerQueueWaitReason;
  deliveryIssue?: string;
  /** The runtime's mark that `deliveryIssue` lies in the attached file. */
  attachmentAtFault?: true;
  cancellable: boolean;
  editable: boolean;
  agentRead: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface QueueSnapshot {
  sessionKey: string;
  paused: boolean;
  pauseReason: QueuePauseReason | null;
  revision: number;
  /** Present when this chat is waiting on a command-line backend (`other_chat` or `after_reply`). */
  cliWaitReason?: ComposerQueueWaitReason;
  items: ServerComposerQueueItem[];
}

/**
 * Thrown by `useChatSync.sendMessage` when a send or enqueue fails before the
 * server accepts it and a user-facing toast has already been shown. Callers
 * (`AgentRuntimeProvider` `onNew`) still restore the draft and attachments to
 * the composer, without showing a second "upload failed" toast.
 */
export class SendPreAcceptError extends Error {
  readonly alreadyToasted = true;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "SendPreAcceptError";
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export function emptyQueueSnapshot(sessionKey: string): QueueSnapshot {
  return {
    sessionKey,
    paused: false,
    pauseReason: null,
    revision: 0,
    items: [],
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeAttachments(value: unknown): ServerQueueAttachment[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: ServerQueueAttachment[] = [];
  for (const entry of value) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const mimeType = typeof rec.mimeType === "string" ? rec.mimeType : "";
    if (!mimeType) continue;
    out.push({
      mimeType,
      ...(typeof rec.fileName === "string" ? { fileName: rec.fileName } : {}),
      ...(typeof rec.workspaceId === "string" ? { workspaceId: rec.workspaceId } : {}),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.size === "number" && Number.isFinite(rec.size) ? { size: rec.size } : {}),
      ...(rec.origin === "voice-recorder" ? { origin: "voice-recorder" as const } : {}),
      ...(typeof rec.content === "string" ? { content: rec.content } : {}),
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeServerQueueItem(raw: unknown): ServerComposerQueueItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const idempotencyKey =
    typeof rec.idempotencyKey === "string" && rec.idempotencyKey.trim()
      ? rec.idempotencyKey.trim()
      : null;
  if (!idempotencyKey) return null;
  const deliveryId =
    typeof rec.deliveryId === "string" && rec.deliveryId.trim()
      ? rec.deliveryId.trim()
      : idempotencyKey;
  const kind =
    rec.kind === "session-settings"
      ? "session-settings"
      : rec.kind === "message"
        ? "message"
        : null;
  if (!kind) return null;
  const state =
    typeof rec.state === "string" && VALID_ITEM_STATES.has(rec.state as ServerComposerQueueItemState)
      ? (rec.state as ServerComposerQueueItemState)
      : "queued";
  const patch = kind === "session-settings" ? (asRecord(rec.patch) ?? {}) : undefined;
  const createdAt = finiteNumber(rec.createdAt) ?? 0;
  const updatedAt = finiteNumber(rec.updatedAt) ?? createdAt;
  const agentRead = rec.agentRead === true || state === "read";
  const defaultEditable =
    kind === "message" && (state === "queued" || state === "paused" || state === "next_turn");
  const defaultCancellable =
    kind === "session-settings" ? state !== "applying" : !agentRead;
  return {
    deliveryId,
    idempotencyKey,
    kind,
    state,
    ...(typeof rec.text === "string" ? { text: rec.text } : {}),
    ...(typeof rec.displayText === "string" ? { displayText: rec.displayText } : {}),
    ...(normalizeAttachments(rec.attachments)
      ? { attachments: normalizeAttachments(rec.attachments) }
      : {}),
    ...(patch ? { patch } : {}),
    ...(rec.processingKind === "audio" ? { processingKind: "audio" as const } : {}),
    ...(typeof rec.steerRejectReason === "string" && rec.steerRejectReason
      ? { steerRejectReason: rec.steerRejectReason }
      : {}),
    ...(rec.ownTurn === true ? { ownTurn: true as const } : {}),
    ...(rec.ownTurn === true && rec.ownTurnStarted === true ? { ownTurnStarted: true as const } : {}),
    ...(rec.waitReason === "other_chat" || rec.waitReason === "after_reply"
      ? { waitReason: rec.waitReason }
      : {}),
    ...(typeof rec.deliveryIssue === "string" && rec.deliveryIssue
      ? { deliveryIssue: rec.deliveryIssue }
      : {}),
    ...(rec.attachmentAtFault === true ? { attachmentAtFault: true as const } : {}),
    cancellable: typeof rec.cancellable === "boolean" ? rec.cancellable : defaultCancellable,
    editable: typeof rec.editable === "boolean" ? rec.editable : defaultEditable,
    agentRead,
    createdAt,
    updatedAt,
  };
}

export function normalizeQueueSnapshot(
  raw: unknown,
  fallbackSessionKey?: string,
): QueueSnapshot | null {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.items)) return null;
  const sessionKey =
    typeof rec.sessionKey === "string" && rec.sessionKey.trim()
      ? rec.sessionKey.trim()
      : (fallbackSessionKey ?? "");
  if (!sessionKey) return null;
  const revision = finiteNumber(rec.revision);
  if (revision === null || revision < 0) return null;
  const paused = rec.paused === true;
  const pauseReason: QueuePauseReason | null =
    paused && (rec.pauseReason === "user" || rec.pauseReason === "error")
      ? rec.pauseReason
      : paused
        ? "user"
        : null;
  const items: ServerComposerQueueItem[] = [];
  for (const entry of rec.items) {
    const normalized = normalizeServerQueueItem(entry);
    if (normalized) items.push(normalized);
  }
  const cliWaitReason: ComposerQueueWaitReason | undefined =
    rec.cliWaitReason === "other_chat" || rec.cliWaitReason === "after_reply"
      ? rec.cliWaitReason
      : undefined;
  return {
    sessionKey,
    paused,
    pauseReason,
    revision,
    ...(cliWaitReason ? { cliWaitReason } : {}),
    items,
  };
}

/**
 * Guard against stale RPC responses arriving after a newer `"chat.queue"` push.
 * Equal revisions still apply so identical-revision refreshes remain idempotent.
 */
export function shouldApplyQueueSnapshot(
  current: QueueSnapshot | null,
  incoming: QueueSnapshot,
): boolean {
  if (!current || current.sessionKey !== incoming.sessionKey) return true;
  return incoming.revision >= current.revision;
}

export function isServerQueueItemInFlight(item: ServerComposerQueueItem): boolean {
  return (
    item.state === "preprocessing" ||
    item.state === "delivering" ||
    item.state === "steered" ||
    item.state === "read" ||
    item.state === "applying"
  );
}

/**
 * Structured check for the server's durable repeat-ID refusal
 * (`ErrorCodes.INVALID_REQUEST`, `details: { reason: "duplicate_message_id" }`).
 */
export function isDuplicateMessageIdError(error: unknown): boolean {
  const rec = asRecord(error);
  if (!rec) return false;
  const directDetails = asRecord(rec.details);
  if (directDetails?.reason === "duplicate_message_id") return true;
  const nestedError = asRecord(rec.error);
  const nestedDetails = asRecord(nestedError?.details);
  return nestedDetails?.reason === "duplicate_message_id";
}

/**
 * Split a `ChatModelContext` session-settings patch for JSON wire transport.
 * Keys whose value is `undefined` mean "remove this field from the queued
 * boundary" (B53), whereas `null` (e.g. `model: null`) is a concrete value
 * meaning routed default and stays inside `patch`.
 */
export function splitSessionSettingsPatch(rawPatch: Record<string, unknown>): {
  patch: Record<string, unknown>;
  unsetFields: string[];
} {
  const patch: Record<string, unknown> = {};
  const unsetFields: string[] = [];
  for (const [key, value] of Object.entries(rawPatch)) {
    if (value === undefined) {
      unsetFields.push(key);
    } else {
      patch[key] = value;
    }
  }
  return { patch, unsetFields };
}

/**
 * Compute the new ordered `idempotencyKey` list when dragging one waiting
 * message over another. Refuses to cross active/non-editable rows or
 * `session-settings` barriers.
 */
export function computeReorderedQueueIds(
  items: readonly ServerComposerQueueItem[],
  draggedId: string,
  targetId: string,
): string[] | null {
  if (!draggedId || !targetId || draggedId === targetId) return null;
  const fromIndex = items.findIndex((item) => item.idempotencyKey === draggedId);
  const toIndex = items.findIndex((item) => item.idempotencyKey === targetId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;
  const dragged = items[fromIndex]!;
  const target = items[toIndex]!;
  if (
    dragged.kind !== "message" ||
    target.kind !== "message" ||
    !dragged.editable ||
    !target.editable
  ) {
    return null;
  }
  const low = Math.min(fromIndex, toIndex);
  const high = Math.max(fromIndex, toIndex);
  for (let idx = low; idx <= high; idx += 1) {
    const candidate = items[idx]!;
    if (candidate.kind === "session-settings" || !candidate.editable) {
      return null;
    }
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return null;
  next.splice(toIndex, 0, moved);
  return next
    .filter((item) => item.kind === "message" && item.editable)
    .map((item) => item.idempotencyKey);
}

/**
 * Best-effort cleanup of stale browser-outbox localStorage entries written by
 * older builds. Never reads or resends them.
 */
let legacyQueueCleanupDone = false;

export function clearLegacyBrowserChatQueues(storage?: Storage | null): void {
  if (!storage && legacyQueueCleanupDone) return;
  let store: Storage | null | undefined = storage;
  try {
    store ??= typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return;
  }
  if (!store) return;
  if (!storage) legacyQueueCleanupDone = true;
  try {
    const keys: string[] = [];
    for (let idx = 0; idx < store.length; idx += 1) {
      const key = store.key(idx);
      if (key && key.startsWith(LEGACY_CHAT_QUEUE_STORAGE_PREFIX)) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      store.removeItem(key);
    }
  } catch {
    // Storage access is best-effort.
  }
}

/**
 * Tracks voice jobs currently being uploaded and handed to the server so
 * `useAudioRecorder` recovery does not surface a duplicate copy mid-upload.
 * Once the server accepts the message the IndexedDB job is deleted; if the
 * upload or enqueue fails before acceptance, clearing this mark lets recorder
 * recovery expose the saved recording again.
 */
const inFlightVoiceUploads = new Map<string, Set<string>>();

export function markVoiceJobUploadInFlight(sessionKey: string, jobId: string): void {
  if (!sessionKey || !jobId) return;
  let jobs = inFlightVoiceUploads.get(sessionKey);
  if (!jobs) {
    jobs = new Set();
    inFlightVoiceUploads.set(sessionKey, jobs);
  }
  jobs.add(jobId);
}

export function clearVoiceJobUploadInFlight(sessionKey: string, jobId: string): void {
  if (!sessionKey || !jobId) return;
  const jobs = inFlightVoiceUploads.get(sessionKey);
  if (!jobs) return;
  jobs.delete(jobId);
  if (jobs.size === 0) inFlightVoiceUploads.delete(sessionKey);
}

export function isVoiceJobUploadInFlight(sessionKey: string, jobId: string): boolean {
  if (!sessionKey || !jobId) return false;
  return inFlightVoiceUploads.get(sessionKey)?.has(jobId) === true;
}
