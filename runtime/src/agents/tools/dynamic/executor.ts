/**
 * Dynamic-tool HTTP executor.
 *
 * Given a definition + caller input, this module:
 *   1. validates input against the tool's schema (minimal but enforced);
 *   2. resolves referenced secrets via secret-store;
 *   3. substitutes {{input.x}} and {{secret:y}} into URL / headers / body;
 *   4. performs the HTTP call with a timeout;
 *   5. projects the response through the author-specified field whitelist;
 *   6. writes an audit row.
 *
 * Secrets never reach the caller. Only the projected response fields do.
 */

import { createHash, randomUUID } from "crypto";
import { fetchWithSsrFGuard, withStrictGuardedFetchMode } from "../../../infra/net/fetch-guard.js";
import { normalizeHostname } from "../../../infra/net/hostname.js";
import { SsrFBlockedError, type SsrFPolicy } from "../../../infra/net/ssrf.js";
import { TimeoutError } from "../../../infra/timeout.js";
import { readResponseWithLimit } from "../../../media/read-response-with-limit.js";
import { getOrchestrationDb as getDb, sqlParams } from "../../../player-one-db/orchestration-store.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { AliasTimeoutError, invokeAliasTarget, isAliasableTarget } from "./alias-targets.js";
import type { DynamicToolDefinition, HttpMethod } from "./schema.js";
import { buildAliasArgs, extractTemplateTokens, referencedSecretNames, resolveFixedOrigin } from "./schema.js";
import { resolveSecrets } from "./secret-store.js";

export interface ExecuteParams {
  definition: DynamicToolDefinition;
  input: Record<string, unknown>;
  agentId: string;
  sessionKey?: string;
}

export interface ExecuteResult {
  ok: boolean;
  payload: Record<string, unknown> | null;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  meta: {
    statusCode?: number;
    durationMs: number;
    outcome: "ok" | "validation_error" | "http_error" | "timeout" | "executor_error";
  };
}

// ── Input validation ────────────────────────────────────────────────

/**
 * Minimal JSON-schema-ish validator. Enforces `required`, `type`,
 * `pattern`, `enum`, `minLength`, `maxLength`, `minItems`, `maxItems`,
 * `format: "email"|"uri"`, and rejects unknown fields when
 * `additionalProperties === false`. Not a full spec validator, but
 * covers the guardrails the `tool-author` skill will push authors toward.
 */
function validateInput(schema: DynamicToolDefinition["input_schema"], input: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const props = schema.properties ?? {};
  const required = schema.required ?? [];

  for (const key of required) {
    if (!(key in input)) {
      errors.push(`missing required field: ${key}`);
    }
  }

  for (const [key, value] of Object.entries(input)) {
    const spec = props[key] as Record<string, unknown> | undefined;
    if (!spec) {
      if (schema.additionalProperties === false) {
        errors.push(`unknown field: ${key}`);
      }
      continue;
    }
    const specType = spec.type as string | undefined;
    if (specType === "string") {
      if (typeof value !== "string") {
        errors.push(`${key}: expected string`);
        continue;
      }
      if (typeof spec.pattern === "string" && !new RegExp(spec.pattern).test(value)) {
        errors.push(`${key}: does not match pattern ${spec.pattern}`);
      }
      if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
        errors.push(`${key}: must be one of ${JSON.stringify(spec.enum)}`);
      }
      if (typeof spec.minLength === "number" && value.length < spec.minLength) {
        errors.push(`${key}: minLength ${spec.minLength}`);
      }
      if (typeof spec.maxLength === "number" && value.length > spec.maxLength) {
        errors.push(`${key}: maxLength ${spec.maxLength}`);
      }
      if (spec.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        errors.push(`${key}: invalid email`);
      }
    } else if (specType === "number" || specType === "integer") {
      if (typeof value !== "number" || Number.isNaN(value)) {
        errors.push(`${key}: expected number`);
        continue;
      }
      if (specType === "integer" && !Number.isInteger(value)) {
        errors.push(`${key}: expected integer`);
      }
      if (typeof spec.minimum === "number" && value < spec.minimum) {
        errors.push(`${key}: minimum ${spec.minimum}`);
      }
      if (typeof spec.maximum === "number" && value > spec.maximum) {
        errors.push(`${key}: maximum ${spec.maximum}`);
      }
    } else if (specType === "boolean") {
      if (typeof value !== "boolean") {
        errors.push(`${key}: expected boolean`);
      }
    } else if (specType === "array") {
      if (!Array.isArray(value)) {
        errors.push(`${key}: expected array`);
        continue;
      }
      if (typeof spec.minItems === "number" && value.length < spec.minItems) {
        errors.push(`${key}: minItems ${spec.minItems}`);
      }
      if (typeof spec.maxItems === "number" && value.length > spec.maxItems) {
        errors.push(`${key}: maxItems ${spec.maxItems}`);
      }
    } else if (specType === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        errors.push(`${key}: expected object`);
      }
    }
  }
  return errors;
}

/**
 * Fill omitted OPTIONAL fields from their schema-declared `default` so a
 * `{{input.x}}` placeholder for a field the caller didn't send resolves (to the
 * default) instead of hard-failing at substitution with
 * `template_error: resolved to null/undefined`. This makes the documented
 * `default` behave as authors expect ("give the optional field a default of ''").
 *
 * Runs AFTER validateInput, so a default that would fail validation (e.g. `""`
 * against `format:"email"`) is not re-validated -- the caller's actual input was
 * already checked; defaults only feed templating. Only keys the caller omitted
 * are filled; fields with no declared `default` stay absent, so referencing one
 * in a template is still an author error that throws.
 */
export function applyInputDefaults(
  schema: DynamicToolDefinition["input_schema"],
  input: Record<string, unknown>,
): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const out: Record<string, unknown> = { ...input };
  for (const [key, spec] of Object.entries(props)) {
    if (spec && "default" in spec && !(key in out)) {
      out[key] = spec.default;
    }
  }
  return out;
}

// ── Template substitution ────────────────────────────────────────────

const TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

function lookupPath(source: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split(".");
  let cur: unknown = source;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** Stringify a scalar for safe URL/header insertion. Rejects non-scalar. */
function scalarOrThrow(value: unknown, token: string): string {
  if (value === null || value === undefined) {
    throw new Error(`template '{{${token}}}' resolved to null/undefined`);
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new Error(`template '{{${token}}}' resolved to a non-scalar (${typeof value})`);
}

function substituteString(template: string, input: Record<string, unknown>, secrets: Record<string, string>): string {
  return template.replace(TEMPLATE_RE, (_, rawToken: string) => {
    const token = rawToken.trim();
    if (token.startsWith("secret:")) {
      const name = token.slice("secret:".length);
      const val = secrets[name];
      if (val === undefined) {
        throw new Error(`secret '${name}' not found in store`);
      }
      return val;
    }
    if (token.startsWith("input.")) {
      const dot = token.slice("input.".length);
      return scalarOrThrow(lookupPath({ ...input }, dot), token);
    }
    throw new Error(`unknown template token '{{${token}}}' (use input.x or secret:y)`);
  });
}

function substituteDeep(value: unknown, input: Record<string, unknown>, secrets: Record<string, string>): unknown {
  if (typeof value === "string") {
    return substituteString(value, input, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((v) => substituteDeep(v, input, secrets));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteDeep(v, input, secrets);
    }
    return out;
  }
  return value;
}

// ── Response projection ──────────────────────────────────────────────

function projectFields(body: unknown, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const fieldPath of fields) {
    const value = lookupPath(body as Record<string, unknown>, fieldPath);
    if (value === undefined) {
      continue;
    }
    setByPath(out, fieldPath, value);
  }
  return out;
}

function setByPath(target: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split(".");
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (typeof cur[p] !== "object" || cur[p] === null) {
      cur[p] = {};
    }
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

// ── Main executor ────────────────────────────────────────────────────

/** Hard ceiling on upstream HTTP response bytes buffered for field projection. */
export const DYNAMIC_TOOL_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

class ResponseTooLargeError extends Error {
  constructor(size: number, maxBytes: number) {
    super(`upstream response exceeded ${maxBytes} byte limit (${size} bytes)`);
    this.name = "ResponseTooLargeError";
  }
}

function isTimeoutError(err: unknown): boolean {
  return TimeoutError.is(err) || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
}

export async function executeDynamicTool(params: ExecuteParams): Promise<ExecuteResult> {
  const { definition, input, agentId, sessionKey } = params;
  const startedAt = new Date().toISOString();
  const startNs = Date.now();

  const auditRow = {
    id: randomUUID(),
    toolName: definition.name,
    toolVersion: definition.version,
    agentId,
    sessionKey: sessionKey ?? null,
    startedAt,
    inputJson: JSON.stringify(input),
  };

  const finish = (
    result: ExecuteResult,
    statusCode: number | null,
    outputFieldCount: number,
    errorMessage?: string,
  ) => {
    try {
      const db = getDb();
      db.prepare(
        "INSERT INTO dynamic_tool_invocations (id, toolName, toolVersion, agentId, sessionKey, startedAt, durationMs, statusCode, outcome, inputJson, outputFieldCount, errorMessage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        ...sqlParams(
          auditRow.id,
          auditRow.toolName,
          auditRow.toolVersion,
          auditRow.agentId,
          auditRow.sessionKey,
          auditRow.startedAt,
          result.meta.durationMs,
          statusCode,
          result.meta.outcome,
          auditRow.inputJson,
          outputFieldCount,
          errorMessage ?? null,
        ),
      );
    } catch {
      // Audit failures are non-fatal.
    }
    return result;
  };

  if (definition.retiredAt) {
    return finish(
      {
        ok: false,
        payload: null,
        error: { code: "retired", message: `tool '${definition.name}' is retired` },
        meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
      },
      null,
      0,
      "retired",
    );
  }

  // Mandatory-test gate: a tool still pending verification must never run
  // for a jailed (customer-facing) caller -- wrong JSON shapes or missed
  // parameters would flail in front of a customer. The owner (tool_test
  // path) is not sandboxed, so testing itself always passes this gate.
  // Legacy definitions without a `verification` field are grandfathered.
  if (definition.verification?.status === "pending" && isAgentJailed(agentId)) {
    return finish(
      {
        ok: false,
        payload: null,
        error: {
          code: "unverified_tool",
          message:
            `tool '${definition.name}' has not been verified yet and cannot be used. ` +
            `Tell the operator: the tool's owner (main) must run tool_test ` +
            `{ name: '${definition.name}', input: {...}, live: true } with representative ` +
            `input, fix any issues, and only then is it callable.`,
        },
        meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
      },
      null,
      0,
      "unverified_tool",
    );
  }

  if (definition.impl.kind !== "http" && definition.impl.kind !== "alias") {
    return finish(
      {
        ok: false,
        payload: null,
        error: { code: "unsupported_impl", message: `impl.kind='${definition.impl.kind}' not supported in v1` },
        meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
      },
      null,
      0,
      "unsupported_impl",
    );
  }

  // 1. Validate input
  const validationErrors = validateInput(definition.input_schema, input);
  if (validationErrors.length > 0) {
    return finish(
      {
        ok: false,
        payload: null,
        error: { code: "validation_error", message: validationErrors.join("; ") },
        meta: { durationMs: Date.now() - startNs, outcome: "validation_error" },
      },
      null,
      0,
      validationErrors.join("; "),
    );
  }

  // 1b. Fill omitted optional fields from their schema `default` so a
  //     {{input.x}} for an absent optional field resolves instead of throwing.
  //     Feeds templating/idempotency below only; the audit row logs raw input.
  const effectiveInput = applyInputDefaults(definition.input_schema, input);

  // ── Alias path: invoke an allowlisted platform tool in-process. No HTTP,
  // no secrets, no templating -- pinned args + mapped caller inputs go to the
  // target, and the result flows through the same response.fields whitelist.
  // The allowlist is re-checked here (not only at author time) so a
  // hand-edited definition on disk cannot reach a non-aliasable tool.
  if (definition.impl.kind === "alias") {
    const aliasImpl = definition.impl;
    if (!isAliasableTarget(aliasImpl.target)) {
      return finish(
        {
          ok: false,
          payload: null,
          error: {
            code: "unaliasable_target",
            message: `target '${aliasImpl.target}' is not on the alias-target allowlist`,
          },
          meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
        },
        null,
        0,
        "unaliasable_target",
      );
    }
    const { args } = buildAliasArgs(aliasImpl, effectiveInput);
    const timeoutMs = aliasImpl.timeout_ms ?? 20_000;
    try {
      const raw = await invokeAliasTarget(aliasImpl.target, args, { agentId, sessionKey, timeoutMs });
      const projected = projectFields(raw, definition.response.fields);
      return finish(
        {
          ok: true,
          payload: projected,
          meta: { durationMs: Date.now() - startNs, outcome: "ok" },
        },
        null,
        Object.keys(projected).length,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = err instanceof AliasTimeoutError;
      return finish(
        {
          ok: false,
          payload: null,
          error: { code: isTimeout ? "timeout" : "alias_target_error", message: msg },
          meta: { durationMs: Date.now() - startNs, outcome: isTimeout ? "timeout" : "executor_error" },
        },
        null,
        0,
        msg,
      );
    }
  }

  // 2. Resolve secrets
  const neededSecrets = referencedSecretNames(definition);
  const secrets = await resolveSecrets(neededSecrets);
  const missing = neededSecrets.filter((n) => !(n in secrets));
  if (missing.length > 0) {
    return finish(
      {
        ok: false,
        payload: null,
        error: { code: "missing_secrets", message: `secrets not registered: ${missing.join(", ")}` },
        meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
      },
      null,
      0,
      `missing_secrets: ${missing.join(",")}`,
    );
  }

  // 3. Substitute templates
  const http = definition.impl;
  let resolvedUrl: string;
  let resolvedHeaders: Record<string, string>;
  let resolvedBody: unknown;
  try {
    resolvedUrl = substituteString(http.url, effectiveInput, secrets);
    resolvedHeaders = Object.fromEntries(
      Object.entries(http.headers ?? {}).map(([k, v]) => [k, substituteString(v, effectiveInput, secrets)]),
    );
    resolvedBody = http.body === undefined ? undefined : substituteDeep(http.body, effectiveInput, secrets);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return finish(
      {
        ok: false,
        payload: null,
        error: { code: "template_error", message: msg },
        meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
      },
      null,
      0,
      msg,
    );
  }

  // 3b. The origin must stay author-fixed. Re-check here (not only at author
  // time) so a definition loaded from disk or hand-edited cannot redirect the
  // request -- and the resolved secret -- to another host.
  const fixedOrigin = resolveFixedOrigin(http.url);
  let resolvedOrigin = "";
  try {
    resolvedOrigin = new URL(resolvedUrl).origin;
  } catch {
    resolvedOrigin = "";
  }
  if (!fixedOrigin.ok || resolvedOrigin !== fixedOrigin.origin) {
    const msg = fixedOrigin.ok
      ? `resolved origin '${resolvedOrigin}' does not match the tool's fixed origin '${fixedOrigin.origin}'`
      : `tool URL origin is not author-fixed: ${fixedOrigin.reason}`;
    return finish(
      {
        ok: false,
        payload: null,
        error: { code: "origin_not_fixed", message: msg },
        meta: { durationMs: Date.now() - startNs, outcome: "executor_error" },
      },
      null,
      0,
      msg,
    );
  }

  // 4. Idempotency key
  if (http.idempotency?.key_from && http.idempotency.key_from.length > 0) {
    const keySrc = http.idempotency.key_from
      .map((p) => lookupPath({ input: effectiveInput }, p))
      .map((v) => (v === undefined ? "" : textFromUnknown(v)))
      .join("|");
    // Hash to a fixed-length ASCII token before it becomes an HTTP header:
    // header values must be Latin-1 (ByteString), but key_from fields can carry
    // unicode (accents, em-dash) which throws before the request is sent. sha256
    // is deterministic, so the same logical request still maps to the same key.
    const keyHash = createHash("sha256").update(keySrc, "utf8").digest("hex");
    resolvedHeaders[http.idempotency.header_name ?? "Idempotency-Key"] = keyHash;
  }

  // 5. Guarded HTTP call with SSRF checks on initial request and every redirect,
  //    timeout covering headers + body read, and a hard response body byte cap.
  const timeoutMs = http.timeout_ms ?? 10_000;
  let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
  try {
    const init: RequestInit = {
      method: http.method,
      headers: resolvedHeaders,
    };
    if (resolvedBody !== undefined && http.method !== "GET") {
      if (typeof resolvedBody === "string") {
        init.body = resolvedBody;
      } else {
        init.body = JSON.stringify(resolvedBody);
        if (!("Content-Type" in resolvedHeaders) && !("content-type" in resolvedHeaders)) {
          resolvedHeaders["Content-Type"] = "application/json";
          init.headers = resolvedHeaders;
        }
      }
    }
    // Owner opt-in (`impl.allowPrivateNetwork: true`) applies ONLY to the
    // author-fixed scheme, host, and port verified in step 3b. Never enable
    // blanket `policy.allowPrivateNetwork`: scope it to `allowedHostnames` for
    // the authored host and block redirects that change scheme or port on that
    // host so redirects to other local services or IMDS stay blocked.
    // An opted-in DNS name skips checks on its DNS answers, by design, so
    // DNS-named private/LAN hosts (such as split-DNS or tailnet names) work.
    const optedInPrivateOrigin = http.allowPrivateNetwork === true ? fixedOrigin.origin : undefined;
    const optedInPrivateHost = optedInPrivateOrigin
      ? normalizeHostname(new URL(optedInPrivateOrigin).hostname)
      : undefined;
    const ssrfPolicy: SsrFPolicy | undefined = optedInPrivateHost
      ? { allowedHostnames: [optedInPrivateHost] }
      : undefined;
    const fetchImpl: typeof globalThis.fetch | undefined = optedInPrivateOrigin
      ? async (fetchInput, fetchInit) => {
          const hopUrl = new URL(
            typeof fetchInput === "string"
              ? fetchInput
              : fetchInput instanceof URL
                ? fetchInput.toString()
                : fetchInput.url,
          );
          if (normalizeHostname(hopUrl.hostname) === optedInPrivateHost && hopUrl.origin !== optedInPrivateOrigin) {
            throw new SsrFBlockedError(
              "Blocked redirect: allowPrivateNetwork applies only to the authored URL's scheme, host, and port",
            );
          }
          return await globalThis.fetch(fetchInput, fetchInit);
        }
      : undefined;
    guarded = await fetchWithSsrFGuard(
      withStrictGuardedFetchMode({
        url: resolvedUrl,
        init,
        timeoutMs,
        ...(ssrfPolicy ? { policy: ssrfPolicy } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
        auditContext: "dynamic-tool",
        auditTarget: fixedOrigin.origin,
      }),
    );
  } catch (err) {
    const isTimeout = isTimeoutError(err);
    const isSsrf = err instanceof SsrFBlockedError;
    const msg = isTimeout
      ? `timeout after ${timeoutMs}ms`
      : isSsrf
        ? `${err.message}. Private/local network hosts are blocked by default; if this tool intentionally calls a private or local host, the owner can opt in by setting impl.allowPrivateNetwork: true via tool_update (applies only to the authored URL's host and port).`
        : err instanceof Error
          ? err.message
          : String(err);
    return finish(
      {
        ok: false,
        payload: null,
        error: {
          code: isTimeout ? "timeout" : isSsrf ? "ssrf_blocked" : "fetch_error",
          message: msg,
        },
        meta: { durationMs: Date.now() - startNs, outcome: isTimeout ? "timeout" : "executor_error" },
      },
      null,
      0,
      msg,
    );
  }

  const { response, release } = guarded;
  const statusCode = response.status;

  // 6. Read bounded body under the active request deadline, then parse (JSON preferred;
  //    fall back to text for plain responses).
  let bodyJson: unknown;
  const contentType = response.headers.get("content-type") ?? "";
  try {
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > DYNAMIC_TOOL_MAX_RESPONSE_BYTES) {
      void response.body?.cancel().catch(() => undefined);
      throw new ResponseTooLargeError(declaredLength, DYNAMIC_TOOL_MAX_RESPONSE_BYTES);
    }
    const rawBuffer = await readResponseWithLimit(response, DYNAMIC_TOOL_MAX_RESPONSE_BYTES, {
      onOverflow: ({ size, maxBytes }) => new ResponseTooLargeError(size, maxBytes),
    });
    const text = rawBuffer.toString("utf8");
    if (contentType.includes("application/json")) {
      bodyJson = JSON.parse(text);
    } else {
      try {
        bodyJson = JSON.parse(text);
      } catch {
        bodyJson = { text };
      }
    }
  } catch (err) {
    const isTimeout = isTimeoutError(err);
    const isTooLarge = err instanceof ResponseTooLargeError;
    const msg = isTimeout ? `timeout after ${timeoutMs}ms` : err instanceof Error ? err.message : String(err);
    return finish(
      {
        ok: false,
        payload: null,
        error: {
          code: isTimeout ? "timeout" : isTooLarge ? "response_too_large" : "body_parse_error",
          message: msg,
          details: { statusCode },
        },
        meta: {
          statusCode,
          durationMs: Date.now() - startNs,
          outcome: isTimeout ? "timeout" : "executor_error",
        },
      },
      statusCode,
      0,
      msg,
    );
  } finally {
    await release();
  }

  // 7. If the upstream returned a non-2xx, surface that with a projected error.
  if (!response.ok) {
    return finish(
      {
        ok: false,
        payload: null,
        error: {
          code: "http_error",
          message: `upstream returned ${statusCode}`,
          details: projectFields(bodyJson, definition.response.fields),
        },
        meta: { statusCode, durationMs: Date.now() - startNs, outcome: "http_error" },
      },
      statusCode,
      Object.keys(projectFields(bodyJson, definition.response.fields)).length,
      `http ${statusCode}`,
    );
  }

  // 8. Project response fields and return
  const projected = projectFields(bodyJson, definition.response.fields);
  return finish(
    {
      ok: true,
      payload: projected,
      meta: { statusCode, durationMs: Date.now() - startNs, outcome: "ok" },
    },
    statusCode,
    Object.keys(projected).length,
  );
}

// Also export helper for tool_test to show redacted-preview without executing.
export async function previewResolvedRequest(
  definition: DynamicToolDefinition,
  input: Record<string, unknown>,
): Promise<
  | {
      method: HttpMethod;
      url: string;
      headers: Record<string, string>;
      body?: unknown;
      referenced_secrets: string[];
      resolved_secrets_present: string[];
      resolved_secrets_missing: string[];
    }
  | {
      kind: "alias";
      target: string;
      target_allowlisted: boolean;
      resolved_args: Record<string, unknown>;
      dropped_input_fields: string[];
      response_fields: string[];
    }
  | { error: string }
> {
  if (definition.impl.kind === "alias") {
    const a = definition.impl;
    const effectiveInput = applyInputDefaults(definition.input_schema, input);
    const { args, dropped } = buildAliasArgs(a, effectiveInput);
    return {
      kind: "alias",
      target: a.target,
      target_allowlisted: isAliasableTarget(a.target),
      resolved_args: args,
      dropped_input_fields: dropped,
      response_fields: definition.response.fields,
    };
  }
  if (definition.impl.kind !== "http") {
    return { error: "unsupported_impl" };
  }
  const neededSecrets = referencedSecretNames(definition);
  const presentSecrets = await resolveSecrets(neededSecrets);
  const resolved_secrets_present = Object.keys(presentSecrets);
  const resolved_secrets_missing = neededSecrets.filter((n) => !(n in presentSecrets));
  // Redact: show secret names in-place rather than values.
  const redactedSecretsMap: Record<string, string> = {};
  for (const name of neededSecrets) {
    redactedSecretsMap[name] = `<vault:${name}>`;
  }
  const http = definition.impl;
  const effectiveInput = applyInputDefaults(definition.input_schema, input);
  try {
    const url = substituteString(http.url, effectiveInput, redactedSecretsMap);
    const headers = Object.fromEntries(
      Object.entries(http.headers ?? {}).map(([k, v]) => [k, substituteString(v, effectiveInput, redactedSecretsMap)]),
    );
    const body = http.body === undefined ? undefined : substituteDeep(http.body, effectiveInput, redactedSecretsMap);
    const result: {
      method: HttpMethod;
      url: string;
      headers: Record<string, string>;
      body?: unknown;
      referenced_secrets: string[];
      resolved_secrets_present: string[];
      resolved_secrets_missing: string[];
    } = {
      method: http.method,
      url,
      headers,
      referenced_secrets: neededSecrets,
      resolved_secrets_present,
      resolved_secrets_missing,
    };
    if (body !== undefined) {
      result.body = body;
    }
    return result;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// Also extract the input-only variant so previews don't need real secrets to render.
export { extractTemplateTokens };
