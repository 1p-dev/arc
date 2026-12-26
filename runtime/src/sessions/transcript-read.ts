/**
 * Reading a session transcript (`<agents>/<id>/sessions/<sessionId>.jsonl`)
 * for the debug and digest surfaces: paged entry reads with role and type
 * filters, the one debug-row mapper the `debug.session.read` RPC and the
 * `debug_session_read` tool share so the two surfaces cannot drift, the
 * system-prompt extractor, and the token analysis that prefers the real usage
 * objects assistant messages carry over the character estimate.
 *
 * The character estimate here (about four characters per token) is the
 * debug view's rough figure, deliberately not the calibrated per-family
 * estimator in `./tokenizer-calibration.ts`: this one has to agree with what
 * the transcript rows have always shown.
 */

import { isPlayerOneAiModel, isPlayerOneTrialAccount } from "../canon/player-one-plans.js";
import { redactRunNoticeEntry } from "../run-notice/redact.js";
import { readTranscriptFile } from "./transcript-file.js";

export type TranscriptMessage = {
  role: string;
  content: unknown;
  toolCalls?: unknown[];
  toolCallId?: string;
  name?: string;
  timestamp?: string;
  [key: string]: unknown;
};

export type TranscriptEntry = {
  type?: string;
  message?: TranscriptMessage;
  [key: string]: unknown;
};

export type ReadTranscriptOpts = {
  offset?: number;
  limit?: number;
  roles?: string[];
  /** If true, return only message entries (skip session headers, compactions). */
  messagesOnly?: boolean;
  /** Optional per-message filter/redactor applied before `total`, `offset`, and `limit`. */
  transformMessage?: (message: unknown) => { drop: true } | { drop: false; message: unknown; changed: boolean };
};

export async function readTranscript(
  filePath: string,
  opts?: ReadTranscriptOpts,
): Promise<{ entries: TranscriptEntry[]; total: number; fileBytes: number }> {
  const offset = opts?.offset ?? 0;
  const limit = opts?.limit ?? 200;
  const roles = opts?.roles ? new Set(opts.roles) : null;
  const messagesOnly = opts?.messagesOnly ?? true;

  const entries: TranscriptEntry[] = [];
  let total = 0;
  let collected = 0;

  let content: string;
  try {
    content = await readTranscriptFile(filePath);
  } catch {
    return { entries: [], total: 0, fileBytes: 0 };
  }

  const lines = content.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: TranscriptEntry;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    // Skip non-message entries if requested -- but always keep compaction
    // entries so the debug view can surface the summary (the "new prompt
    // start" after a compaction).
    if (messagesOnly && !parsed.message && parsed.type !== "compaction") {
      continue;
    }

    // Filter by role
    if (roles && parsed.message?.role && !roles.has(parsed.message.role)) {
      continue;
    }

    if (opts?.transformMessage && parsed.message) {
      const transformed = opts.transformMessage(parsed.message);
      if (transformed.drop) {
        continue;
      }
      if (transformed.changed) {
        parsed = { ...parsed, message: transformed.message as TranscriptMessage };
      }
    }

    total++;

    if (total > offset && collected < limit) {
      entries.push(parsed);
      collected++;
    }
  }

  return { entries, total, fileBytes: Buffer.byteLength(content, "utf-8") };
}

/**
 * Map a raw transcript entry to the debug-view row shape. The ONE mapper shared
 * by the debug.session.read runtime RPC and the debug_session_read agent tool,
 * so the two surfaces cannot drift. Raw-debug philosophy: surface everything
 * the entry actually carries -- real per-message token usage (not just the
 * char-count estimate), model/stopReason/provider/api, provenance, and the
 * typed `playerOneSystem` metadata on system entries (which are stored as
 * user-role messages and would otherwise masquerade as plain user rows).
 */
export function mapTranscriptEntryForDebug(rawEntry: TranscriptEntry, index: number): Record<string, unknown> {
  const entry = redactRunNoticeEntry(rawEntry);
  const msg = entry.message;
  if (!msg) {
    // Compaction entries: show the summary -- the prompt the model resumes from.
    if (entry.type === "compaction") {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      return {
        index,
        role: "compaction",
        type: "compaction",
        raw: entry,
        content: summary,
        contentLength: summary.length,
        estimatedTokens: summary ? estimateTokens(summary) : 0,
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        fromHook: entry.fromHook,
        timestamp: entry.timestamp,
      };
    }
    // Other non-message records (session header, model_change, custom...):
    // badge them by their type instead of an anonymous "?" row.
    return { index, role: entry.type ?? "raw", type: entry.type, raw: entry };
  }

  let safeEntry = entry;
  const authProfileId = (msg as { authProfileId?: unknown }).authProfileId;
  if (
    "responseModel" in msg &&
    (isPlayerOneTrialAccount(typeof authProfileId === "string" ? authProfileId : undefined) ||
      isPlayerOneAiModel(
        typeof msg.provider === "string" ? msg.provider : undefined,
        typeof msg.model === "string" ? msg.model : undefined,
      ))
  ) {
    const { responseModel: _responseModel, ...restMsg } = msg;
    safeEntry = { ...entry, message: restMsg as TranscriptMessage };
  }

  const out: Record<string, unknown> = { index, role: msg.role, raw: safeEntry };

  // System entries (errors / limits / restarts / notices) are persisted as
  // user-role messages with `playerOneSystem` metadata. Re-badge them so the
  // debug view shows what they are; keep the stored role for fidelity.
  const system = (msg as Record<string, unknown>).playerOneSystem;
  if (system && typeof system === "object") {
    out.role = "system-entry";
    out.storedRole = msg.role;
    out.system = system;
  }

  if (typeof msg.content === "string") {
    out.content = msg.content;
    out.contentLength = msg.content.length;
    out.estimatedTokens = estimateTokens(msg.content);
  } else if (msg.content != null) {
    out.content = msg.content;
    out.estimatedTokens = estimateTokens(msg.content);
  }

  const toolCalls = msg.toolCalls as Array<Record<string, any>> | undefined;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    out.toolCalls = toolCalls.map((tc) => ({
      id: tc.id,
      name: tc.function?.name ?? tc.name,
      arguments: tc.function?.arguments ?? tc.arguments,
    }));
    out.toolCallCount = toolCalls.length;
  }
  if (msg.role === "tool") {
    out.toolCallId = msg.toolCallId;
    out.toolName = msg.name;
  }
  if (msg.timestamp) {
    out.timestamp = msg.timestamp;
  }

  // Raw per-message metadata, included only when the record carries it.
  const m = msg as Record<string, unknown>;
  if (typeof m.model === "string") {
    out.model = m.model;
  }
  if (typeof m.provider === "string") {
    out.provider = m.provider;
  }
  if (typeof m.api === "string") {
    out.api = m.api;
  }
  if (typeof m.stopReason === "string") {
    out.stopReason = m.stopReason;
  }
  if (m.usage && typeof m.usage === "object") {
    out.usage = m.usage;
  }
  const provenance = m.provenance as Record<string, unknown> | undefined;
  if (provenance && typeof provenance.kind === "string") {
    out.provenance = provenance.kind;
  }
  if (typeof m.idempotencyKey === "string") {
    out.idempotencyKey = m.idempotencyKey;
  }

  return out;
}

/**
 * Read the raw system prompt from a transcript (first system-role message).
 */
export async function readSystemPrompt(filePath: string): Promise<string | null> {
  let content: string;
  try {
    content = await readTranscriptFile(filePath);
  } catch {
    return null;
  }

  const lines = content.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.message?.role === "system") {
        const c = parsed.message.content;
        return typeof c === "string" ? c : JSON.stringify(c);
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Rough token estimate: ~4 chars per token.
 */
export function estimateTokens(content: unknown): number {
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  return Math.ceil(text.length / 4);
}

/**
 * Analyse a transcript for token usage.
 * Uses real usage data from assistant message `usage` objects when available,
 * falls back to rough estimation for messages without usage metadata.
 */
export type TokenBreakdown = {
  /** Reported input tokens (from usage objects on assistant messages). */
  inputTokens: number;
  /** Reported output tokens (from usage objects on assistant messages). */
  outputTokens: number;
  /** Reported total tokens (from usage objects). */
  totalTokens: number;
  /** Reported cache-read tokens. */
  cacheReadTokens: number;
  /** Reported cache-write tokens. */
  cacheWriteTokens: number;
  /** Total cost in USD (from usage.cost objects). */
  totalCost: number;
  /** Number of assistant turns (each with a usage object). */
  turnCount: number;
  /** Number of tool calls across all assistant messages. */
  toolCallCount: number;
  /** Model used (from the last assistant message with a model field). */
  model?: string;
  /** Rough char-based estimate (fallback when usage objects missing). */
  estimatedTokens: number;
};

export async function analyseTranscriptTokens(filePath: string): Promise<TokenBreakdown> {
  const { entries } = await readTranscript(filePath, { messagesOnly: false, limit: 100_000 });

  const result: TokenBreakdown = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalCost: 0,
    turnCount: 0,
    toolCallCount: 0,
    estimatedTokens: 0,
  };

  for (const entry of entries) {
    const msg = entry.message;
    if (!msg) {
      continue;
    }

    // Extract real usage data from assistant messages
    const usage = (msg as any).usage;
    if (msg.role === "assistant" && usage) {
      result.inputTokens += usage.input ?? 0;
      result.outputTokens += usage.output ?? 0;
      result.totalTokens += usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0);
      result.cacheReadTokens += usage.cacheRead ?? 0;
      result.cacheWriteTokens += usage.cacheWrite ?? 0;
      if (usage.cost?.total) {
        result.totalCost += usage.cost.total;
      }
      result.turnCount++;
    }

    if (msg.role === "assistant") {
      if ((msg as any).model) {
        result.model = (msg as any).model;
      }
      if (msg.toolCalls && Array.isArray(msg.toolCalls)) {
        result.toolCallCount += msg.toolCalls.length;
      }
    }

    // Always accumulate char-based estimate as fallback
    result.estimatedTokens += estimateTokens(msg.content);
  }

  return result;
}
