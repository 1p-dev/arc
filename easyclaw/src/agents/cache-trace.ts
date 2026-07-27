import crypto from "node:crypto";
import path from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveUserPath } from "../utils.js";
import { parseBooleanValue } from "../utils/boolean.js";
import { safeJsonStringify } from "../utils/safe-json.js";
import { sanitizeDiagnosticPayload } from "./payload-redaction.js";
import { getQueuedFileWriter, type QueuedFileWriter } from "./queued-file-writer.js";
import { buildAgentTraceBase } from "./trace-base.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "./usage.js";

export type CacheTraceStage =
  | "session:loaded"
  | "session:sanitized"
  | "session:limited"
  | "prompt:before"
  | "prompt:images"
  | "stream:context"
  | "stream:result"
  | "session:after";

export type CacheTraceEvent = {
  ts: string;
  seq: number;
  stage: CacheTraceStage;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  workspaceDir?: string;
  prompt?: string;
  system?: unknown;
  options?: Record<string, unknown>;
  model?: Record<string, unknown>;
  messages?: AgentMessage[];
  messageCount?: number;
  messageRoles?: Array<string | undefined>;
  messageFingerprints?: string[];
  messagesDigest?: string;
  systemDigest?: string;
  tools?: unknown;
  toolsDigest?: string;
  call?: number;
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitRatio?: number;
  ttftMs?: number;
  modeTransition?: boolean;
  compactionBoundary?: boolean;
  compactionCount?: number;
  note?: string;
  error?: string;
};

export type CacheTrace = {
  enabled: true;
  filePath: string;
  recordStage: (stage: CacheTraceStage, payload?: Partial<CacheTraceEvent>) => void;
  wrapStreamFn: (streamFn: StreamFn) => StreamFn;
};

type CacheTraceInit = {
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  workspaceDir?: string;
  writer?: CacheTraceWriter;
};

type CacheTraceConfig = {
  enabled: boolean;
  filePath: string;
  includeMessages: boolean;
  includePrompt: boolean;
  includeSystem: boolean;
};

type CacheTraceWriter = QueuedFileWriter;

const writers = new Map<string, CacheTraceWriter>();

function resolveCacheTraceConfig(params: CacheTraceInit): CacheTraceConfig {
  const env = params.env ?? process.env;
  const config = params.cfg?.diagnostics?.cacheTrace;
  const envEnabled = parseBooleanValue(env.OPENCLAW_CACHE_TRACE);
  const enabled = envEnabled ?? config?.enabled ?? false;
  const fileOverride = config?.filePath?.trim() || env.OPENCLAW_CACHE_TRACE_FILE?.trim();
  const filePath = fileOverride
    ? resolveUserPath(fileOverride)
    : path.join(resolveStateDir(env), "logs", "cache-trace.jsonl");

  const includeMessages =
    parseBooleanValue(env.OPENCLAW_CACHE_TRACE_MESSAGES) ?? config?.includeMessages;
  const includePrompt = parseBooleanValue(env.OPENCLAW_CACHE_TRACE_PROMPT) ?? config?.includePrompt;
  const includeSystem = parseBooleanValue(env.OPENCLAW_CACHE_TRACE_SYSTEM) ?? config?.includeSystem;

  return {
    enabled,
    filePath,
    includeMessages: includeMessages ?? true,
    includePrompt: includePrompt ?? true,
    includeSystem: includeSystem ?? true,
  };
}

function getWriter(filePath: string): CacheTraceWriter {
  return getQueuedFileWriter(writers, filePath);
}

function stableStringify(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return JSON.stringify(String(value));
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (seen.has(value)) {
    return JSON.stringify("[Circular]");
  }
  seen.add(value);
  if (value instanceof Error) {
    return stableStringify(
      {
        name: value.name,
        message: value.message,
        stack: value.stack,
      },
      seen,
    );
  }
  if (value instanceof Uint8Array) {
    return stableStringify(
      {
        type: "Uint8Array",
        data: Buffer.from(value).toString("base64"),
      },
      seen,
    );
  }
  if (Array.isArray(value)) {
    const serializedEntries: string[] = [];
    for (const entry of value) {
      serializedEntries.push(stableStringify(entry, seen));
    }
    return `[${serializedEntries.join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const serializedFields: string[] = [];
  for (const key of Object.keys(record).toSorted()) {
    serializedFields.push(`${JSON.stringify(key)}:${stableStringify(record[key], seen)}`);
  }
  return `{${serializedFields.join(",")}}`;
}

function digest(value: unknown): string {
  const serialized = stableStringify(value);
  return crypto.createHash("sha256").update(serialized).digest("hex");
}

function summarizeMessages(messages: AgentMessage[]): {
  messageCount: number;
  messageRoles: Array<string | undefined>;
  messageFingerprints: string[];
  messagesDigest: string;
} {
  const messageFingerprints = messages.map((msg) => digest(msg));
  return {
    messageCount: messages.length,
    messageRoles: messages.map((msg) => (msg as { role?: string }).role),
    messageFingerprints,
    messagesDigest: digest(messageFingerprints.join("|")),
  };
}

function hasTrailingConversationModeTransition(messages: AgentMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const raw = messages[index] as unknown as Record<string, unknown>;
    const meta = raw.openclawSystem;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      const entry = meta as { type?: unknown; data?: unknown };
      const data =
        entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
          ? (entry.data as Record<string, unknown>)
          : undefined;
      if (entry.type === "mode-change" && data?.source === "conversation-mode") {
        return true;
      }
    }
    if (raw.role === "assistant") {
      return false;
    }
  }
  return false;
}

function hasCompactionBoundary(messages: AgentMessage[]): boolean {
  return messages.some(
    (message) => (message as unknown as { role?: unknown }).role === "compactionSummary",
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type StreamLike = Awaited<ReturnType<StreamFn>>;

const CONTENT_EVENT_RE = /^(text|thinking|toolcall)_/;

function instrumentCacheStream<T extends StreamLike>(
  stream: T,
  params: {
    call: number;
    requestAt: number;
    model: Record<string, unknown>;
    modeTransition: boolean;
    compactionBoundary: boolean;
    recordStage: CacheTrace["recordStage"];
  },
): T {
  let ttftMs: number | undefined;
  let resultRecorded = false;

  const recordResult = (message?: unknown, error?: unknown): void => {
    if (resultRecorded) {
      return;
    }
    resultRecorded = true;
    const usageRaw =
      message && typeof message === "object" && !Array.isArray(message)
        ? (message as { usage?: unknown }).usage
        : undefined;
    const usage = normalizeUsage(usageRaw as UsageLike | undefined);
    const promptTokens = derivePromptTokens(usage); // secret-scan-ok -- usage count.
    const cacheReadTokens = usage?.cacheRead; // secret-scan-ok -- usage count.
    params.recordStage("stream:result", {
      call: params.call,
      model: params.model,
      inputTokens: usage?.input, // secret-scan-ok -- usage count.
      outputTokens: usage?.output, // secret-scan-ok -- usage count.
      promptTokens,
      cacheReadTokens,
      cacheWriteTokens: usage?.cacheWrite, // secret-scan-ok -- usage count.
      cacheHitRatio:
        promptTokens !== undefined && promptTokens > 0
          ? (cacheReadTokens ?? 0) / promptTokens
          : undefined,
      ttftMs,
      modeTransition: params.modeTransition,
      compactionBoundary: params.compactionBoundary,
      error: error === undefined ? undefined : describeError(error),
    });
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] =
    function () {
      const iterator = originalAsyncIterator();
      return {
        async next() {
          try {
            const result = await iterator.next();
            if (result.done) {
              recordResult();
              return result;
            }
            const event = result.value as {
              type?: unknown;
              message?: unknown;
              error?: unknown;
            };
            if (
              ttftMs === undefined &&
              typeof event.type === "string" &&
              CONTENT_EVENT_RE.test(event.type)
            ) {
              ttftMs = Date.now() - params.requestAt;
            }
            if (event.type === "done") {
              recordResult(event.message);
            } else if (event.type === "error") {
              recordResult(event.error, event.error);
            }
            return result;
          } catch (error) {
            recordResult(undefined, error);
            throw error;
          }
        },
        async return(value?: unknown) {
          recordResult();
          return iterator.return?.(value) ?? { done: true as const, value: undefined };
        },
        async throw(error?: unknown) {
          recordResult(undefined, error);
          return iterator.throw?.(error) ?? { done: true as const, value: undefined };
        },
      };
    };

  const resultStream = stream as T & { result?: () => Promise<unknown> };
  const originalResult = resultStream.result?.bind(stream);
  if (originalResult) {
    resultStream.result = async () => {
      try {
        const message = await originalResult();
        recordResult(message);
        return message;
      } catch (error) {
        recordResult(undefined, error);
        throw error;
      }
    };
  }
  return stream;
}

export function createCacheTrace(params: CacheTraceInit): CacheTrace | null {
  const cfg = resolveCacheTraceConfig(params);
  if (!cfg.enabled) {
    return null;
  }

  const writer = params.writer ?? getWriter(cfg.filePath);
  let seq = 0;
  let streamCall = 0;
  let pendingModeTransition = false;

  const base: Omit<CacheTraceEvent, "ts" | "seq" | "stage"> = buildAgentTraceBase(params);

  const recordStage: CacheTrace["recordStage"] = (stage, payload = {}) => {
    const event: CacheTraceEvent = {
      ...base,
      ts: new Date().toISOString(),
      seq: (seq += 1),
      stage,
    };

    if (payload.prompt !== undefined && cfg.includePrompt) {
      event.prompt = payload.prompt;
    }
    if (payload.system !== undefined && cfg.includeSystem) {
      event.system = sanitizeDiagnosticPayload(payload.system);
      event.systemDigest = digest(payload.system);
    } else if (payload.system !== undefined) {
      event.systemDigest = digest(payload.system);
    }
    if (payload.tools !== undefined) {
      event.toolsDigest = digest(payload.tools);
    }
    if (payload.options) {
      event.options = sanitizeDiagnosticPayload(payload.options) as Record<string, unknown>;
    }
    if (payload.model) {
      event.model = sanitizeDiagnosticPayload(payload.model) as Record<string, unknown>;
    }

    const messages = payload.messages;
    if (Array.isArray(messages)) {
      if (stage === "session:loaded") {
        pendingModeTransition = hasTrailingConversationModeTransition(messages);
      }
      if (payload.compactionBoundary === undefined && hasCompactionBoundary(messages)) {
        event.compactionBoundary = true;
      }
      const summary = summarizeMessages(messages);
      event.messageCount = summary.messageCount;
      event.messageRoles = summary.messageRoles;
      event.messageFingerprints = summary.messageFingerprints;
      event.messagesDigest = summary.messagesDigest;
      if (cfg.includeMessages) {
        event.messages = sanitizeDiagnosticPayload(messages) as AgentMessage[];
      }
    }

    if (payload.call !== undefined) {
      event.call = payload.call;
    }
    if (payload.inputTokens !== undefined) {
      event.inputTokens = payload.inputTokens; // secret-scan-ok -- usage count.
    }
    if (payload.outputTokens !== undefined) {
      event.outputTokens = payload.outputTokens; // secret-scan-ok -- usage count.
    }
    if (payload.promptTokens !== undefined) {
      event.promptTokens = payload.promptTokens; // secret-scan-ok -- usage count.
    }
    if (payload.cacheReadTokens !== undefined) {
      event.cacheReadTokens = payload.cacheReadTokens; // secret-scan-ok -- usage count.
    }
    if (payload.cacheWriteTokens !== undefined) {
      event.cacheWriteTokens = payload.cacheWriteTokens; // secret-scan-ok -- usage count.
    }
    if (payload.cacheHitRatio !== undefined) {
      event.cacheHitRatio = payload.cacheHitRatio;
    }
    if (payload.ttftMs !== undefined) {
      event.ttftMs = payload.ttftMs;
    }
    if (payload.modeTransition !== undefined) {
      event.modeTransition = payload.modeTransition;
    } else if (stage === "session:loaded" && pendingModeTransition) {
      event.modeTransition = true;
    }
    if (payload.compactionBoundary !== undefined) {
      event.compactionBoundary = payload.compactionBoundary;
    }
    if (payload.compactionCount !== undefined) {
      event.compactionCount = payload.compactionCount;
    }

    if (payload.note) {
      event.note = payload.note;
    }
    if (payload.error) {
      event.error = payload.error;
    }

    const line = safeJsonStringify(event);
    if (!line) {
      return;
    }
    writer.write(`${line}\n`);
  };

  const wrapStreamFn: CacheTrace["wrapStreamFn"] = (streamFn) => {
    const wrapped: StreamFn = (model, context, options) => {
      const call = (streamCall += 1);
      const requestAt = Date.now();
      const messages = (context as { messages?: AgentMessage[] }).messages ?? [];
      const modeTransition = pendingModeTransition;
      const compactionBoundary = hasCompactionBoundary(messages);
      const modelTrace = {
        id: model?.id,
        provider: model?.provider,
        api: model?.api,
      };
      pendingModeTransition = false;
      recordStage("stream:context", {
        call,
        model: modelTrace,
        system:
          (context as { systemPrompt?: unknown }).systemPrompt ??
          (context as { system?: unknown }).system,
        tools: (context as { tools?: unknown }).tools,
        messages,
        options: (options ?? {}) as Record<string, unknown>,
        modeTransition,
        compactionBoundary,
      });
      const instrument = (stream: StreamLike) =>
        instrumentCacheStream(stream, {
          call,
          requestAt,
          model: modelTrace,
          modeTransition,
          compactionBoundary,
          recordStage,
        });
      try {
        const maybeStream = streamFn(model, context, options);
        if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
          return Promise.resolve(maybeStream).then(instrument, (error) => {
            recordStage("stream:result", {
              call,
              model: modelTrace,
              modeTransition,
              compactionBoundary,
              error: describeError(error),
            });
            throw error;
          });
        }
        return instrument(maybeStream as StreamLike);
      } catch (error) {
        recordStage("stream:result", {
          call,
          model: modelTrace,
          modeTransition,
          compactionBoundary,
          error: describeError(error),
        });
        throw error;
      }
    };
    return wrapped;
  };

  return {
    enabled: true,
    filePath: cfg.filePath,
    recordStage,
    wrapStreamFn,
  };
}
