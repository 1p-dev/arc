import { randomUUID } from "crypto";

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { FlowRun } from "../../flowdown/lib/types.js";
import { startArtifactRun, stopArtifactRun } from "./flowArtifactRunner.js";
import {
  appendRuntimeEvent,
  getRun,
  listEvents,
  listRuns,
  newId,
  saveRunResult,
} from "./flowRegistry.js";

type GatewayHandler = (args: { params?: Record<string, unknown>; respond: (ok: boolean, payload?: unknown) => void }) => Promise<void> | void;

type JsonSchema = Record<string, unknown>;

type ValidationResult =
  | { valid: true; errors: [] }
  | { valid: false; errors: string[] };

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);

export function registerFlowRuntimeGateway(api: OpenClawPluginApi): void {
  register(api, "flow.runs.start", async (params) => {
    const run = startArtifactRun({
      workspaceId: requiredString(params.workspaceId, "workspaceId"),
      flowName: requiredString(params.flowName, "flowName"),
      artifact: params.artifact as any,
      input: isPlainObject(params.input) ? params.input : {},
      agentId: typeof params.agentId === "string" ? params.agentId : undefined,
      flowPath: typeof params.flowPath === "string" ? params.flowPath : undefined,
      parentRunId: typeof params.parentRunId === "string" ? params.parentRunId : null,
      callerStep: typeof params.callerStep === "string" ? params.callerStep : null,
      gatewayUrl: typeof params.gatewayUrl === "string" ? params.gatewayUrl : undefined,
      triggeredBy: isPlainObject(params.triggeredBy) ? params.triggeredBy as any : undefined,
    });
    return { run };
  });

  register(api, "flow.runs.stop", async (params) => {
    const run = await stopArtifactRun(requiredString(params.runId, "runId"), stringParam(params.reason, "stopped_by_request"));
    return { run };
  });

  register(api, "flow.runs.get", async (params) => {
    const run = requireRun(params);
    return { run };
  });

  register(api, "flow.runs.list", async (params) => ({
    runs: listRuns({
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      flowName: typeof params.flowName === "string" ? params.flowName : undefined,
      status: parseRunStatusFilter(params.status),
      limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
      offset: params.offset == null ? undefined : numberParam(params.offset, "offset"),
    }),
  }));

  register(api, "flow.runs.events", async (params) => ({
    events: listEvents({
      runId: requiredString(params.runId, "runId"),
      since: params.since == null ? undefined : numberParam(params.since, "since"),
      limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
    }),
  }));

  register(api, "flow.runtime.log", async (params) => {
    const run = requireRun(params);
    const level = stringParam(params.level, "info");
    if (!["debug", "info", "warn", "error"].includes(level)) {
      throw new Error("level must be debug, info, warn, or error");
    }
    const message = requiredString(params.message, "message");
    const event = appendRuntimeEvent(run.id, "runtime_log", {
      level,
      message,
      data: params.data ?? null,
    });
    return { event };
  });

  register(api, "flow.runtime.updateStatus", async (params) => {
    const run = requireRun(params);
    const statusText = requiredString(params.statusText ?? params.status, "statusText");
    const event = appendRuntimeEvent(run.id, "runtime_status_updated", {
      statusText,
      data: params.data ?? null,
    });
    return { event };
  });

  register(api, "flow.runtime.setProgress", async (params) => {
    const run = requireRun(params);
    const completed = numberParam(params.completed, "completed");
    const total = params.total == null ? null : numberParam(params.total, "total");
    if (completed < 0) throw new Error("completed must be >= 0");
    if (total != null && total < 0) throw new Error("total must be >= 0");
    const event = appendRuntimeEvent(run.id, "runtime_progress_updated", {
      completed,
      total,
      label: typeof params.label === "string" ? params.label : null,
    });
    return { event };
  });

  register(api, "flow.runtime.emitEvent", async (params) => {
    const run = requireRun(params);
    const type = requiredString(params.type, "type");
    const event = appendRuntimeEvent(run.id, "runtime_event", {
      type,
      payload: params.payload ?? null,
    });
    return { event };
  });

  register(api, "flow.runtime.saveResult", async (params) => {
    const run = requireRun(params);
    const updated = await saveRunResult(run.id, params.result ?? null);
    return { run: updated };
  });

  register(api, "flow.runtime.heartbeat", async (params) => {
    const run = requireRun(params);
    const stopRequested = TERMINAL_STATUSES.has(run.status);
    return {
      runId: run.id,
      status: run.status,
      stopRequested,
      reason: stopRequested ? (run.terminalReason ?? `run_${run.status}`) : null,
    };
  });

  register(api, "flow.runtime.callAgent", async (params) => callAgent(api, params));
}

function register(
  api: OpenClawPluginApi,
  method: string,
  handler: (params: Record<string, unknown>) => Promise<unknown>,
): void {
  api.registerGatewayMethod(method, (async ({ params, respond }) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  }) as GatewayHandler);
}

async function callAgent(api: OpenClawPluginApi, params: Record<string, unknown>) {
  const run = requireRun(params);
  const callId = `call_${newId()}`;
  const agentId = typeof params.agentId === "string" && params.agentId.trim()
    ? params.agentId.trim()
    : run.agentId || "main";
  const prompt = requiredString(params.prompt, "prompt");
  const timeoutMs = params.timeoutMs == null ? 300_000 : numberParam(params.timeoutMs, "timeoutMs");
  const responseFormat = parseResponseFormat(params.responseFormat);
  const maxValidationAttempts = Math.max(
    1,
    Math.min(5, params.maxValidationAttempts == null ? 2 : numberParam(params.maxValidationAttempts, "maxValidationAttempts")),
  );
  const sessionKey = `flow-runtime:${run.id}:${callId}`;

  appendRuntimeEvent(run.id, "agent_call_started", {
    callId,
    agentId,
    responseFormat: responseFormat.kind,
    metadata: params.metadata ?? null,
  });

  let lastText = "";
  let lastErrors: string[] = [];
  const attempts = responseFormat.kind === "json_schema" ? maxValidationAttempts : 1;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const message = buildAgentPrompt({
      prompt,
      responseFormat,
      validationErrors: lastErrors,
      attempt,
    });

    let agentRunId = "";
    try {
      const started = await api.runtime.subagent.run({
        sessionKey,
        message,
        deliver: true,
        idempotencyKey: `${callId}:${attempt}:${randomUUID()}`,
      });
      agentRunId = started.runId;
      const waited = await api.runtime.subagent.waitForRun({ runId: agentRunId, timeoutMs });
      if (waited.status === "timeout") {
        appendRuntimeEvent(run.id, "agent_call_failed", {
          callId,
          agentId,
          status: "timed_out",
          attempts: attempt,
        });
        return {
          callId,
          status: "timed_out",
          text: null,
          data: null,
          timedOut: true,
          validation: responseFormat.kind === "json_schema"
            ? { valid: false, attempts: attempt, errors: ["agent call timed out"] }
            : undefined,
        };
      }
      if (waited.status === "error") {
        const error = waited.error || "agent run failed";
        appendRuntimeEvent(run.id, "agent_call_failed", {
          callId,
          agentId,
          status: "failed",
          error,
          attempts: attempt,
        });
        return {
          callId,
          status: "failed",
          text: null,
          data: null,
          timedOut: false,
          error,
        };
      }

      const messages = await api.runtime.subagent.getSessionMessages({ sessionKey, limit: 30 });
      lastText = extractLastAssistantText(messages.messages);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      appendRuntimeEvent(run.id, "agent_call_failed", {
        callId,
        agentId,
        status: "failed",
        error,
        agentRunId,
        attempts: attempt,
      });
      return {
        callId,
        status: "failed",
        text: null,
        data: null,
        timedOut: false,
        error,
      };
    }

    if (responseFormat.kind === "text") {
      appendRuntimeEvent(run.id, "agent_call_completed", {
        callId,
        agentId,
        responseFormat: "text",
      });
      return {
        callId,
        status: "completed",
        text: lastText,
        data: null,
        timedOut: false,
      };
    }

    const parsed = parseJsonFromText(lastText);
    if (!parsed.ok) {
      lastErrors = [parsed.error];
      continue;
    }
    const validation = validateJsonSchema(parsed.value, responseFormat.schema);
    if (!validation.valid) {
      lastErrors = validation.errors;
      continue;
    }

    appendRuntimeEvent(run.id, "agent_call_completed", {
      callId,
      agentId,
      responseFormat: "json_schema",
      attempts: attempt,
      schemaName: responseFormat.name,
    });
    return {
      callId,
      status: "completed",
      text: null,
      data: parsed.value,
      timedOut: false,
      validation: {
        valid: true,
        attempts: attempt,
        errors: [],
      },
    };
  }

  appendRuntimeEvent(run.id, "agent_call_failed", {
    callId,
    agentId,
    status: "invalid_response",
    attempts,
    errors: lastErrors,
  });
  return {
    callId,
    status: "invalid_response",
    text: lastText || null,
    data: null,
    timedOut: false,
    validation: {
      valid: false,
      attempts,
      errors: lastErrors,
    },
  };
}

function requireRun(params: Record<string, unknown>): FlowRun {
  const runId = requiredString(params.runId, "runId");
  const run = getRun(runId);
  if (!run) throw new Error(`run not found: ${runId}`);
  return run;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function stringParam(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function numberParam(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function parseRunStatusFilter(value: unknown): any {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  if (value == null) return undefined;
  throw new Error("status must be a string or array of strings");
}

type ResponseFormat =
  | { kind: "text" }
  | { kind: "json_schema"; name?: string; schema: JsonSchema };

function parseResponseFormat(value: unknown): ResponseFormat {
  if (value == null || value === "text") return { kind: "text" };
  if (typeof value !== "object") throw new Error("responseFormat must be text or json_schema");
  const obj = value as Record<string, unknown>;
  if (obj.type !== "json_schema") {
    throw new Error("responseFormat.type must be json_schema");
  }
  if (!obj.schema || typeof obj.schema !== "object" || Array.isArray(obj.schema)) {
    throw new Error("responseFormat.schema is required");
  }
  return {
    kind: "json_schema",
    name: typeof obj.name === "string" ? obj.name : undefined,
    schema: obj.schema as JsonSchema,
  };
}

function buildAgentPrompt(params: {
  prompt: string;
  responseFormat: ResponseFormat;
  validationErrors: string[];
  attempt: number;
}): string {
  if (params.responseFormat.kind === "text") return params.prompt;

  const retry = params.validationErrors.length > 0
    ? `\n\nYour previous response failed validation. Fix these errors:\n${params.validationErrors.map((e) => `- ${e}`).join("\n")}\n`
    : "";
  return `${params.prompt}

Return ONLY valid JSON matching this JSON Schema. Do not wrap the JSON in markdown. Do not include commentary.

Schema:
${JSON.stringify(params.responseFormat.schema, null, 2)}${retry}`;
}

function extractLastAssistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "assistant") continue;
    const text = extractContentText(msg.content);
    if (text.trim()) return text.trim();
  }
  return "";
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const obj = part as Record<string, unknown>;
    if (typeof obj.text === "string") parts.push(obj.text);
  }
  return parts.join("\n");
}

function parseJsonFromText(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "empty response" };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const match = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (match?.[1]) {
      try {
        return { ok: true, value: JSON.parse(match[1].trim()) };
      } catch {
        return { ok: false, error: "response contained a JSON code block but it was invalid JSON" };
      }
    }
    return { ok: false, error: "response was not valid JSON" };
  }
}

export function validateJsonSchema(value: unknown, schema: JsonSchema): ValidationResult {
  const errors: string[] = [];
  validateValue(value, schema, "$", errors);
  return errors.length === 0 ? { valid: true, errors: [] } : { valid: false, errors };
}

function validateValue(value: unknown, schema: JsonSchema, path: string, errors: string[]): void {
  if (typeof schema.const !== "undefined" && value !== schema.const) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }

  const type = schema.type;
  if (typeof type === "string" && !matchesType(value, type)) {
    errors.push(`${path} must be ${type}`);
    return;
  }

  if (type === "object" || (type == null && isPlainObject(value) && schema.properties)) {
    if (!isPlainObject(value)) {
      errors.push(`${path} must be object`);
      return;
    }
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required.filter((v): v is string => typeof v === "string") : [];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${path}.${key} is required`);
    }
    const properties = isPlainObject(schema.properties) ? schema.properties as Record<string, unknown> : {};
    for (const [key, childSchema] of Object.entries(properties)) {
      if (key in obj && isPlainObject(childSchema)) {
        validateValue(obj[key], childSchema as JsonSchema, `${path}.${key}`, errors);
      }
    }
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(properties));
      for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) errors.push(`${path}.${key} is not allowed`);
      }
    }
  }

  if (type === "array" || (type == null && Array.isArray(value) && schema.items)) {
    if (!Array.isArray(value)) {
      errors.push(`${path} must be array`);
      return;
    }
    if (isPlainObject(schema.items)) {
      value.forEach((item, index) => validateValue(item, schema.items as JsonSchema, `${path}[${index}]`, errors));
    }
  }
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object": return isPlainObject(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isInteger(value);
    case "null": return value === null;
    default: return true;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
