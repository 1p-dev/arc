/**
 * What the model was actually handed, for one session, switched on live.
 *
 * Before this, nothing on a running install could answer that question without
 * a restart or a config write. `.prompt-capture.json` records `systemPrompt`,
 * `userPrompt` and a history COUNT and drops the message array
 * (`agents/prompt-config/capture.ts`, `sessions/llm-capture-hooks.ts`);
 * `PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG` and `PLAYER_ONE_TELEPHONY_MODEL_CAPTURE` are
 * environment variables, so they cost a restart; `diagnostics.cacheTrace` is a
 * config write. A shakedown that judges what the model received has to capture
 * the provider copy, and on 2026-09-06 the mai reading lane stopped on exactly
 * that: every instrument that carries it was off and none could be turned on.
 *
 * So the switch is session metadata -- `captureModelCopy` on the session
 * entry, set through the ordinary `sessions.patch` RPC -- and the capture is
 * scoped to that one session. No restart, no config write, nothing global.
 *
 * The wrapper installs INNERMOST in `run/attempt.ts`'s stream-function chain,
 * beside the telephony capture: every wrapper above it transforms the context
 * on the way in, the team-chat annotator included, so this is the last view
 * before the provider and the array it sees is the annotated one.
 *
 * Each provider request is written whole -- role, timestamp, the message text,
 * and a typed summary for tool calls, tool results, images and custom parts --
 * through `sanitizeDiagnosticPayload`, so credential-named fields are dropped
 * and base64 image payloads become a digest and a byte count. Never a raw
 * secret, never binary. The files live under the session's own state
 * directory, capped at the last `MODEL_COPY_CAPTURE_DEFAULT_CAP` requests, and
 * are read back through `sessions.modelCopy.list` / `.read` so a reading lane
 * never needs the filesystem.
 */

import fs from "node:fs";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { sanitizeDiagnosticPayload } from "../agents/payload-redaction.js";
import { redactSensitiveToolResult } from "../agents/sensitive-tool-result.js";
import { resolvePlayerOneAgentDir } from "../canon/paths.js";
import { redactRunNoticeMessage } from "../run-notice/redact.js";

/** Directory under the agent's own state directory holding the captures. */
export const MODEL_COPY_CAPTURE_DIR = "model-copy";

/** Requests kept per session. The oldest beyond this are removed. */
export const MODEL_COPY_CAPTURE_DEFAULT_CAP = 20;

/** A capture file name: what the read RPC is allowed to open. */
export const MODEL_COPY_CAPTURE_FILE_RE = /^[A-Za-z0-9._-]+\.json$/;

/** One non-text piece of a message, named rather than reproduced. */
export type ModelCopyPart = {
  type: string;
  /** Tool call / tool result name. */
  name?: string;
  /** Tool call id, or the tool call a result answers. */
  id?: string;
  /** Characters of text this part carries, when it carries text. */
  chars?: number;
  /** Arguments size for a tool call. The arguments themselves are not written. */
  argumentChars?: number;
  /** Image mime type. The data is redacted by the shared helper. */
  mimeType?: string;
  /** Image payload, replaced by the redaction helper before anything is written. */
  data?: string;
};

/** One message of the provider's copy. */
export type ModelCopyMessage = {
  index: number;
  role: string;
  /** Provider-bound timestamp in milliseconds, when the message carries one. */
  timestampMs?: number;
  /** The same instant as an ISO string, for reading. */
  timestamp?: string;
  chars: number;
  text: string;
  /** The runtime's own typed-entry marker (`playerOneSystem.type`), when present. */
  entry?: string;
  /** A custom record's declared type, when it survived to the provider. */
  customType?: string;
  /** A custom record's details, sanitised. */
  details?: unknown;
  parts?: ModelCopyPart[];
};

/** One provider request, as written to disk. */
export type ModelCopyCaptureRecord = {
  capturedAt: string;
  sessionKey?: string;
  sessionId?: string;
  runId: string;
  request: number;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  messageCount: number;
  messages: ModelCopyMessage[];
};

/** One row of `sessions.modelCopy.list`. */
export type ModelCopyCaptureListing = {
  file: string;
  bytes: number;
  modifiedAt: string;
  runId?: string;
  request?: number;
  capturedAt?: string;
  messageCount?: number;
};

/**
 * Whether this session asked for its provider copy to be captured. The flag is
 * an explicit `true`: a stored string, a 1 or a stray truthy value is not the
 * operator switching a diagnostic on.
 */
export function modelCopyCaptureEnabled(entry: { captureModelCopy?: unknown } | undefined): boolean {
  return entry?.captureModelCopy === true;
}

/** `<agents>/<agentId>/model-copy/<sessionId>` through the canon resolver. */
export function resolveModelCopyDir(params: { agentId: string; sessionId: string }): string {
  return path.join(resolvePlayerOneAgentDir(params.agentId), MODEL_COPY_CAPTURE_DIR, sanitizeSegment(params.sessionId));
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replaceAll(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return cleaned || "unknown";
}

function blockText(block: unknown): string {
  if (!block || typeof block !== "object") {
    return "";
  }
  const typed = block as { type?: unknown; text?: unknown };
  return typed.type === "text" && typeof typed.text === "string" ? typed.text : "";
}

function summarizePart(block: unknown): ModelCopyPart | undefined {
  if (!block || typeof block !== "object") {
    return undefined;
  }
  const typed = block as {
    type?: unknown;
    name?: unknown;
    id?: unknown;
    toolName?: unknown;
    toolCallId?: unknown;
    text?: unknown;
    arguments?: unknown;
    mimeType?: unknown;
    media_type?: unknown;
    data?: unknown;
  };
  const type = typeof typed.type === "string" ? typed.type : "unknown";
  if (type === "text") {
    return undefined;
  }
  const part: ModelCopyPart = { type };
  const name =
    typeof typed.name === "string" ? typed.name : typeof typed.toolName === "string" ? typed.toolName : undefined;
  if (name) {
    part.name = name;
  }
  const id =
    typeof typed.id === "string" ? typed.id : typeof typed.toolCallId === "string" ? typed.toolCallId : undefined;
  if (id) {
    part.id = id;
  }
  if (typeof typed.text === "string") {
    part.chars = typed.text.length;
  }
  if (typed.arguments !== undefined) {
    // The size, never the arguments: a tool call's arguments are user data and
    // can carry anything at all.
    part.argumentChars = safeLength(typed.arguments);
  }
  const mimeType =
    typeof typed.mimeType === "string"
      ? typed.mimeType
      : typeof typed.media_type === "string"
        ? typed.media_type
        : undefined;
  if (mimeType) {
    part.mimeType = mimeType;
  }
  if (typeof typed.data === "string") {
    // Handed to the shared redaction helper, which replaces it with a digest
    // and a byte count. Nothing binary is ever written.
    part.data = typed.data;
  }
  return part;
}

function safeLength(value: unknown): number {
  if (typeof value === "string") {
    return value.length;
  }
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * One message projected: the role, the timestamp, the text whole, and a typed
 * summary of everything that is not text.
 */
export function projectModelCopyMessage(message: unknown, index: number): ModelCopyMessage {
  const safeMessage = redactRunNoticeMessage(redactSensitiveToolResult(message));
  const raw = (safeMessage ?? {}) as {
    role?: unknown;
    content?: unknown;
    timestamp?: unknown;
    customType?: unknown;
    details?: unknown;
    playerOneSystem?: { type?: unknown };
  };
  const content = raw.content;
  let text = "";
  let parts: ModelCopyPart[] | undefined;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const texts: string[] = [];
    const summaries: ModelCopyPart[] = [];
    for (const block of content) {
      const blockTextValue = blockText(block);
      if (blockTextValue) {
        texts.push(blockTextValue);
      }
      const summary = summarizePart(block);
      if (summary) {
        summaries.push(summary);
      }
    }
    text = texts.join("\n");
    if (summaries.length > 0) {
      parts = summaries;
    }
  }
  const projected: ModelCopyMessage = {
    index,
    role: typeof raw.role === "string" ? raw.role : "?",
    chars: text.length,
    text,
  };
  if (typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)) {
    projected.timestampMs = raw.timestamp;
    projected.timestamp = new Date(raw.timestamp).toISOString();
  } else if (typeof raw.timestamp === "string" && raw.timestamp) {
    projected.timestamp = raw.timestamp;
  }
  if (typeof raw.playerOneSystem?.type === "string") {
    projected.entry = raw.playerOneSystem.type;
  }
  if (typeof raw.customType === "string") {
    projected.customType = raw.customType;
  }
  if (raw.details !== undefined) {
    projected.details = raw.details;
  }
  if (parts) {
    projected.parts = parts;
  }
  return projected;
}

/** The whole provider-bound array, projected message by message. */
export function projectModelCopyMessages(messages: readonly unknown[]): ModelCopyMessage[] {
  return messages.map((message, index) => projectModelCopyMessage(message, index));
}

/**
 * Build the record for one provider request and run it through the shared
 * diagnostic redaction: credential-named fields are dropped and base64 image
 * data becomes `<redacted>` plus a byte count and a digest.
 */
export function buildModelCopyCaptureRecord(params: {
  messages: readonly unknown[];
  runId: string;
  request: number;
  sessionKey?: string;
  sessionId?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  now?: () => number;
}): unknown {
  const record: ModelCopyCaptureRecord = {
    capturedAt: new Date(params.now?.() ?? Date.now()).toISOString(),
    runId: params.runId,
    request: params.request,
    messageCount: params.messages.length,
    messages: projectModelCopyMessages(params.messages),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.provider ? { provider: params.provider } : {}),
    ...(params.modelId ? { modelId: params.modelId } : {}),
    ...(params.modelApi === undefined ? {} : { modelApi: params.modelApi }),
  };
  return sanitizeDiagnosticPayload(record);
}

/** `<runId>-<n>.json` split into its run prefix and its request number. */
function captureOrderKey(name: string): { prefix: string; index: number } {
  const matched = /^(.*)-(\d+)\.json$/.exec(name);
  return matched ? { prefix: matched[1], index: Number(matched[2]) } : { prefix: name, index: -1 };
}

function compareCapturesOldestFirst(a: { name: string; at: number }, b: { name: string; at: number }): number {
  if (a.at !== b.at) {
    return a.at - b.at;
  }
  const keyA = captureOrderKey(a.name);
  const keyB = captureOrderKey(b.name);
  if (keyA.prefix !== keyB.prefix) {
    return keyA.prefix.localeCompare(keyB.prefix);
  }
  return keyA.index - keyB.index;
}

/** Keep the newest `cap` captures in a directory; remove the rest. */
export function pruneModelCopyCaptures(dir: string, cap: number): void {
  if (cap <= 0) {
    return;
  }
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((name) => MODEL_COPY_CAPTURE_FILE_RE.test(name));
  } catch {
    return;
  }
  if (files.length <= cap) {
    return;
  }
  const dated = files
    .map((name) => {
      try {
        return { name, at: fs.statSync(path.join(dir, name)).mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((entry): entry is { name: string; at: number } => entry !== undefined)
    // Oldest first. Several requests of one run land inside the same
    // millisecond, so the tiebreak reads the request number NUMERICALLY: a
    // plain string sort puts `-10` before `-9` and prunes the wrong capture.
    .toSorted(compareCapturesOldestFirst);
  for (const entry of dated.slice(0, Math.max(0, dated.length - cap))) {
    try {
      fs.unlinkSync(path.join(dir, entry.name));
    } catch {
      // A capture removed underneath us is exactly what we wanted.
    }
  }
}

/**
 * Wrap the provider stream function so every request on this run writes its
 * model-bound message array. Install it innermost.
 */
export function wrapStreamFnModelCopyCapture(
  baseFn: StreamFn,
  params: {
    dir: string;
    runId: string;
    sessionKey?: string;
    sessionId?: string;
    provider?: string;
    modelId?: string;
    modelApi?: string | null;
    cap?: number;
    now?: () => number;
    onError?: (error: unknown) => void;
  },
): StreamFn {
  let requestIndex = 0;
  const cap = params.cap ?? MODEL_COPY_CAPTURE_DEFAULT_CAP;
  return (model, context, options) => {
    const messages = (context as unknown as { messages?: unknown })?.messages;
    if (Array.isArray(messages)) {
      requestIndex += 1;
      try {
        const record = buildModelCopyCaptureRecord({
          messages,
          runId: params.runId,
          request: requestIndex,
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(params.provider ? { provider: params.provider } : {}),
          ...(params.modelId ? { modelId: params.modelId } : {}),
          ...(params.modelApi === undefined ? {} : { modelApi: params.modelApi }),
          ...(params.now ? { now: params.now } : {}),
        });
        fs.mkdirSync(params.dir, { recursive: true });
        // Written synchronously so the file is on disk before the provider
        // answers: a capture that lost a race with the reply would read as a
        // request the model never received.
        fs.writeFileSync(
          path.join(params.dir, `${sanitizeSegment(params.runId)}-${requestIndex}.json`),
          `${JSON.stringify(record, null, 2)}\n`,
          "utf8",
        );
        pruneModelCopyCaptures(params.dir, cap);
      } catch (error) {
        // A diagnostic never fails a turn.
        params.onError?.(error);
      }
    }
    return baseFn(model, context, options);
  };
}

/**
 * The capture for one session, or undefined when the session did not ask for
 * one. Undefined is the whole of the off path: no directory, no file, no
 * wrapper, no per-request work.
 */
export function createModelCopyCapture(params: {
  entry: { captureModelCopy?: unknown } | undefined;
  agentId: string;
  sessionId: string;
  runId: string;
  sessionKey?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  cap?: number;
  onError?: (error: unknown) => void;
}): { dir: string; wrapStreamFn: (streamFn: StreamFn) => StreamFn } | undefined {
  if (!modelCopyCaptureEnabled(params.entry)) {
    return undefined;
  }
  const dir = resolveModelCopyDir({ agentId: params.agentId, sessionId: params.sessionId });
  return {
    dir,
    wrapStreamFn: (streamFn: StreamFn) =>
      wrapStreamFnModelCopyCapture(streamFn, {
        dir,
        runId: params.runId,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.modelId ? { modelId: params.modelId } : {}),
        ...(params.modelApi === undefined ? {} : { modelApi: params.modelApi }),
        ...(params.cap === undefined ? {} : { cap: params.cap }),
        ...(params.onError ? { onError: params.onError } : {}),
      }),
  };
}

/** The captures held for one session, newest first. */
export function listModelCopyCaptures(params: {
  agentId: string;
  sessionId: string;
  limit?: number;
}): ModelCopyCaptureListing[] {
  const dir = resolveModelCopyDir({ agentId: params.agentId, sessionId: params.sessionId });
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => MODEL_COPY_CAPTURE_FILE_RE.test(name));
  } catch {
    return [];
  }
  const rows: ModelCopyCaptureListing[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const row: ModelCopyCaptureListing = {
      file: name,
      bytes: stat.size,
      modifiedAt: new Date(stat.mtimeMs).toISOString(),
    };
    const parsed = readModelCopyCaptureFile(full);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Partial<ModelCopyCaptureRecord>;
      if (typeof record.runId === "string") {
        row.runId = record.runId;
      }
      if (typeof record.request === "number") {
        row.request = record.request;
      }
      if (typeof record.capturedAt === "string") {
        row.capturedAt = record.capturedAt;
      }
      if (typeof record.messageCount === "number") {
        row.messageCount = record.messageCount;
      }
    }
    rows.push(row);
  }
  // Newest first, with the same numeric tiebreak the prune uses.
  rows.sort((a, b) =>
    compareCapturesOldestFirst(
      { name: b.file, at: Date.parse(b.modifiedAt) },
      { name: a.file, at: Date.parse(a.modifiedAt) },
    ),
  );
  const limit = params.limit;
  return typeof limit === "number" && limit > 0 ? rows.slice(0, limit) : rows;
}

function readModelCopyCaptureFile(full: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch {
    return undefined;
  }
}

/** One capture, read back whole. `undefined` when there is no such capture. */
export function readModelCopyCapture(params: { agentId: string; sessionId: string; file: string }): unknown {
  if (!MODEL_COPY_CAPTURE_FILE_RE.test(params.file)) {
    return undefined;
  }
  const dir = resolveModelCopyDir({ agentId: params.agentId, sessionId: params.sessionId });
  return readModelCopyCaptureFile(path.join(dir, params.file));
}
