import crypto from "node:crypto";
import path from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveUserPath } from "../utils.js";
import { parseBooleanValue } from "../utils/boolean.js";
import { safeJsonStringify } from "../utils/safe-json.js";
import { redactImageDataForDiagnostics } from "./payload-redaction.js";
import { getQueuedFileWriter, type QueuedFileWriter } from "./queued-file-writer.js";

type PayloadLogStage = "request" | "usage";

type PayloadLogEvent = {
  ts: string;
  stage: PayloadLogStage;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  workspaceDir?: string;
  payload?: unknown;
  usage?: Record<string, unknown>;
  error?: string;
  payloadDigest?: string;
};

type PayloadLogConfig = {
  enabled: boolean;
  filePath: string;
  cacheDiagnosis: boolean;
};

// previous_message_id per session for the cache-diagnosis beta. Debug-scoped
// and bounded: entries are tiny and the cap only matters on long-lived
// gateways with the payload log left on.
const lastResponseIdBySession = new Map<string, string>();
const LAST_RESPONSE_ID_CAP = 512;

function rememberResponseId(sessionKey: string, responseId: string): void {
  if (lastResponseIdBySession.size >= LAST_RESPONSE_ID_CAP && !lastResponseIdBySession.has(sessionKey)) {
    const oldest = lastResponseIdBySession.keys().next().value;
    if (oldest !== undefined) {
      lastResponseIdBySession.delete(oldest);
    }
  }
  lastResponseIdBySession.set(sessionKey, responseId);
}

type PayloadLogWriter = QueuedFileWriter;

const writers = new Map<string, PayloadLogWriter>();
const log = createSubsystemLogger("agent/anthropic-payload");

function resolvePayloadLogConfig(env: NodeJS.ProcessEnv): PayloadLogConfig {
  const enabled = parseBooleanValue(env.OPENCLAW_ANTHROPIC_PAYLOAD_LOG) ?? false;
  const fileOverride = env.OPENCLAW_ANTHROPIC_PAYLOAD_LOG_FILE?.trim();
  const filePath = fileOverride
    ? resolveUserPath(fileOverride)
    : path.join(resolveStateDir(env), "logs", "anthropic-payload.jsonl");
  // Threads the cache-diagnosis beta (previous_message_id in, cache_miss_reason
  // out) through logged requests. Needs the postinstall pi-ai patch, which
  // pushes the beta header for the same env flag.
  const cacheDiagnosis = parseBooleanValue(env.OPENCLAW_ANTHROPIC_CACHE_DIAGNOSIS) ?? false;
  return { enabled, filePath, cacheDiagnosis };
}

function getWriter(filePath: string): PayloadLogWriter {
  return getQueuedFileWriter(writers, filePath);
}

function formatError(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
    return String(error);
  }
  if (error && typeof error === "object") {
    return safeJsonStringify(error) ?? "unknown error";
  }
  return undefined;
}

function digest(value: unknown): string | undefined {
  const serialized = safeJsonStringify(value);
  if (!serialized) {
    return undefined;
  }
  return crypto.createHash("sha256").update(serialized).digest("hex");
}

function isAnthropicModel(model: Model<Api> | undefined | null): boolean {
  return (model as { api?: unknown })?.api === "anthropic-messages";
}

type LastAssistant = {
  usage: Record<string, unknown>;
  responseId?: string;
  cacheDiagnostics?: unknown;
};

function findLastAssistant(messages: AgentMessage[]): LastAssistant | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as {
      role?: unknown;
      usage?: unknown;
      responseId?: unknown;
      cacheDiagnostics?: unknown;
    };
    if (msg?.role === "assistant" && msg.usage && typeof msg.usage === "object") {
      return {
        usage: msg.usage as Record<string, unknown>,
        responseId: typeof msg.responseId === "string" ? msg.responseId : undefined,
        cacheDiagnostics: msg.cacheDiagnostics,
      };
    }
  }
  return null;
}

export type AnthropicPayloadLogger = {
  enabled: true;
  wrapStreamFn: (streamFn: StreamFn) => StreamFn;
  recordUsage: (messages: AgentMessage[], error?: unknown) => void;
};

export function createAnthropicPayloadLogger(params: {
  env?: NodeJS.ProcessEnv;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  workspaceDir?: string;
  writer?: PayloadLogWriter;
}): AnthropicPayloadLogger | null {
  const env = params.env ?? process.env;
  const cfg = resolvePayloadLogConfig(env);
  if (!cfg.enabled) {
    return null;
  }

  const writer = params.writer ?? getWriter(cfg.filePath);
  const base: Omit<PayloadLogEvent, "ts" | "stage"> = {
    runId: params.runId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    provider: params.provider,
    modelId: params.modelId,
    modelApi: params.modelApi,
    workspaceDir: params.workspaceDir,
  };

  const record = (event: PayloadLogEvent) => {
    const line = safeJsonStringify(event);
    if (!line) {
      return;
    }
    writer.write(`${line}\n`);
  };

  const wrapStreamFn: AnthropicPayloadLogger["wrapStreamFn"] = (streamFn) => {
    const wrapped: StreamFn = (model, context, options) => {
      if (!isAnthropicModel(model)) {
        return streamFn(model, context, options);
      }
      const nextOnPayload = async (payload: unknown) => {
        let effective = payload;
        if (cfg.cacheDiagnosis && payload && typeof payload === "object") {
          effective = {
            ...(payload as Record<string, unknown>),
            diagnostics: {
              previous_message_id: params.sessionKey
                ? (lastResponseIdBySession.get(params.sessionKey) ?? null)
                : null,
            },
          };
        }
        const redactedPayload = redactImageDataForDiagnostics(effective);
        record({
          ...base,
          ts: new Date().toISOString(),
          stage: "request",
          payload: redactedPayload,
          payloadDigest: digest(redactedPayload),
        });
        const next = await options?.onPayload?.(effective, model);
        return next ?? (cfg.cacheDiagnosis ? effective : undefined);
      };
      return streamFn(model, context, {
        ...options,
        onPayload: nextOnPayload,
      });
    };
    return wrapped;
  };

  const recordUsage: AnthropicPayloadLogger["recordUsage"] = (messages, error) => {
    const last = findLastAssistant(messages);
    const errorMessage = formatError(error);
    if (!last) {
      if (errorMessage) {
        record({
          ...base,
          ts: new Date().toISOString(),
          stage: "usage",
          error: errorMessage,
        });
      }
      return;
    }
    if (cfg.cacheDiagnosis && params.sessionKey && last.responseId) {
      rememberResponseId(params.sessionKey, last.responseId);
    }
    const diagnostics = last.cacheDiagnostics;
    record({
      ...base,
      ts: new Date().toISOString(),
      stage: "usage",
      usage: last.usage,
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      error: errorMessage,
    });
    const reason = (diagnostics as { cache_miss_reason?: { type?: string; cache_missed_input_tokens?: number } } | null)
      ?.cache_miss_reason;
    if (reason?.type) {
      log.warn(
        `cache_miss_reason: ${reason.type}` +
          (typeof reason.cache_missed_input_tokens === "number"
            ? ` (~${reason.cache_missed_input_tokens} input tokens after divergence)`
            : "") +
          ` sessionKey=${params.sessionKey ?? "?"} runId=${params.runId ?? "?"}`,
      );
    }
    log.info("anthropic usage", {
      runId: params.runId,
      sessionId: params.sessionId,
      usage: last.usage,
    });
  };

  log.info("anthropic payload logger enabled", { filePath: writer.filePath });
  return { enabled: true, wrapStreamFn, recordUsage };
}
