/**
 * Dynamic-tool definition schema + validation.
 *
 * A dynamic tool is a JSON description of an external capability that the
 * main agent authors. At runtime, a generic executor reads the definition,
 * resolves secrets + input substitutions, calls the target system, and
 * projects the response through a whitelist. Sandboxed agents see the tool
 * natively; credentials live on main's side of the boundary.
 *
 * This file is pure -- types and a validator, no I/O. Keep it that way so
 * unit tests can import it without pulling in the DB or filesystem.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type DynamicToolImpl =
  | {
      kind: "http";
      method: HttpMethod;
      /** URL with {{input.xxx}} path/query substitutions. Origin + template are author-time fixed. */
      url: string;
      /** Optional headers. Values may contain {{secret:name}} or {{input.xxx}}. */
      headers?: Record<string, string>;
      /** Optional body. Object -> JSON-encoded; string -> sent as-is. */
      body?: unknown;
      /** Wall-clock timeout in ms. Defaults to 10000 if omitted. */
      timeout_ms?: number;
      /** Retry-safe writes: build an idempotency-key header from input fields. */
      idempotency?: { key_from: string[]; header_name?: string };
    }
  | {
      /** v2 script handler. Reserved; not executed in v1. */
      kind: "script";
      /** Declared secret names the handler is allowed to read. */
      allowed_secrets?: string[];
    };

export interface ResponseProjection {
  /**
   * Dot-notation paths into the response body. Only these fields flow back
   * to the calling agent; anything else is dropped. Matches JSONPath-lite
   * semantics: `a.b` indexes object keys, `a.0` indexes array elements.
   */
  fields: string[];
}

export interface DynamicToolDefinition {
  /** Unique, snake_case tool name. Must not collide with a built-in plugin tool. */
  name: string;
  /** Short UI label. Falls back to name. */
  label?: string;
  /** Natural-language description the LLM reads. Be explicit about when to call it. */
  description: string;
  /**
   * JSON Schema the LLM sees as the tool's parameter schema. Use strict
   * validation (required, pattern, enum, maxLength). This is also enforced
   * at runtime before the HTTP call.
   */
  input_schema: {
    type: "object";
    required?: string[];
    properties: Record<string, unknown>;
    additionalProperties?: boolean;
  };
  impl: DynamicToolImpl;
  response: ResponseProjection;
  /** Per-agent targeting. Union with availableToGroups. */
  availableToAgents?: string[];
  /** Group-level targeting. Union with availableToAgents. */
  availableToGroups?: string[];
  /** Provenance. */
  createdAt: string;
  createdBy: string;
  /** Monotonic integer, bumped on tool_update. */
  version: number;
  /** Set by tool_retire; runtime refuses execution when present. */
  retiredAt?: string;
  /**
   * Mandatory-test state. `tool_create` writes `{status:"pending"}` and the
   * executor REFUSES sandboxed callers while it is pending -- an untested
   * tool (wrong JSON shape, missed parameter) must never flail in front of
   * a customer-facing jailed agent. A successful owner-run `tool_test`
   * promotes it to `verified`; `tool_update` resets it to pending (a new
   * version may change shapes). Definitions predating this field have no
   * `verification` at all and are grandfathered (no gate).
   */
  verification?: {
    status: "pending" | "verified";
    /** Set on promotion to verified. */
    testedAt?: string;
    /** "live" = upstream actually called; "dry_run" = resolved-request only
     * (accepted explicitly for side-effectful upstreams). */
    mode?: "live" | "dry_run";
    /** Agent that ran the verifying tool_test. */
    by?: string;
  };
}

// ── Validation ───────────────────────────────────────────────────────

const NAME_RE = /^[a-z][a-z0-9_]{2,63}$/;
const SECRET_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const HTTP_METHODS: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

/**
 * Validate a candidate definition against the structural contract. Returns
 * the list of problems found; empty list means valid. Caller should also
 * perform runtime checks (name collision, schema sanity, etc.).
 */
export function validateDefinition(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!input || typeof input !== "object") {
    return { valid: false, issues: [{ path: "", message: "definition must be an object" }] };
  }
  const def = input as Partial<DynamicToolDefinition>;

  if (typeof def.name !== "string" || !NAME_RE.test(def.name)) {
    add("name", "must match /^[a-z][a-z0-9_]{2,63}$/ (snake_case)");
  }
  if (typeof def.description !== "string" || def.description.trim().length < 10) {
    add("description", "must be a non-trivial string describing when the LLM should call this tool");
  }
  if (def.label !== undefined && typeof def.label !== "string") {
    add("label", "must be a string when provided");
  }

  // input_schema
  if (!def.input_schema || typeof def.input_schema !== "object") {
    add("input_schema", "required");
  } else {
    if (def.input_schema.type !== "object") add("input_schema.type", "must be 'object'");
    if (!def.input_schema.properties || typeof def.input_schema.properties !== "object") {
      add("input_schema.properties", "required object");
    }
    if (def.input_schema.required !== undefined && !Array.isArray(def.input_schema.required)) {
      add("input_schema.required", "must be an array of strings");
    }
  }

  // impl
  if (!def.impl || typeof def.impl !== "object") {
    add("impl", "required");
  } else if (def.impl.kind === "http") {
    const h = def.impl;
    if (!HTTP_METHODS.includes(h.method)) {
      add("impl.method", `must be one of: ${HTTP_METHODS.join(", ")}`);
    }
    if (typeof h.url !== "string" || !h.url) {
      add("impl.url", "required non-empty string");
    } else {
      const origin = resolveFixedOrigin(h.url);
      if (!origin.ok) add("impl.url", origin.reason);
    }
    if (h.timeout_ms !== undefined) {
      if (typeof h.timeout_ms !== "number" || h.timeout_ms < 100 || h.timeout_ms > 120_000) {
        add("impl.timeout_ms", "must be a number in [100, 120000]");
      }
    }
    if (h.headers !== undefined) {
      if (typeof h.headers !== "object" || h.headers === null || Array.isArray(h.headers)) {
        add("impl.headers", "must be an object");
      } else {
        for (const [k, v] of Object.entries(h.headers)) {
          if (typeof v !== "string") add(`impl.headers.${k}`, "header value must be a string");
        }
      }
    }
    if (h.idempotency !== undefined) {
      if (!h.idempotency.key_from || !Array.isArray(h.idempotency.key_from) || h.idempotency.key_from.length === 0) {
        add("impl.idempotency.key_from", "must be a non-empty array of input field paths");
      }
    }
    // Input values may not flow into the URL origin or be used as full headers --
    // only specific substitution points (path, body). We check templating paths:
    const urlTokens = extractTemplateTokens(h.url);
    for (const tok of urlTokens) {
      if (tok.startsWith("secret:")) {
        // secrets in URL would leak into logs; reject.
        add("impl.url", `secret reference '{{${tok}}}' not allowed in URL -- put in headers`);
      }
    }
  } else if (def.impl.kind === "script") {
    add("impl.kind", "script handlers are reserved; not supported in v1");
  } else {
    add("impl.kind", "must be 'http' (v1)");
  }

  // response
  if (!def.response || typeof def.response !== "object") {
    add("response", "required");
  } else if (!Array.isArray(def.response.fields)) {
    add("response.fields", "must be an array of dot-notation paths");
  }

  // targeting
  if (def.availableToAgents !== undefined && !Array.isArray(def.availableToAgents)) {
    add("availableToAgents", "must be an array of agent ids");
  }
  if (def.availableToGroups !== undefined && !Array.isArray(def.availableToGroups)) {
    add("availableToGroups", "must be an array of group ids");
  }
  if (
    (def.availableToAgents === undefined || def.availableToAgents.length === 0) &&
    (def.availableToGroups === undefined || def.availableToGroups.length === 0)
  ) {
    add("availableToAgents|availableToGroups", "at least one targeting entry is required");
  }

  return { valid: issues.length === 0, issues };
}

// ── Template helpers ─────────────────────────────────────────────────

const TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

export function extractTemplateTokens(template: string): string[] {
  const tokens: string[] = [];
  for (const match of template.matchAll(TEMPLATE_RE)) {
    tokens.push(match[1].trim());
  }
  return tokens;
}

/**
 * Distinctive, DNS-valid sentinel swapped in for {{...}} placeholders when we
 * need to parse a URL template structurally. Alnum so it stays legal in the
 * host position; unusual enough that a literal host would never contain it.
 */
const TEMPLATE_SENTINEL = "d0yntpl0placeholder";

/**
 * Resolve the fixed origin of an http(s) URL template.
 *
 * Placeholders ({{input.x}} / {{secret:y}}) are allowed ONLY in the path and
 * query string. Any placeholder in the authority -- scheme, userinfo, host, or
 * port -- is rejected: the origin a dynamic tool calls must be author-fixed so
 * a (possibly prompt-injected) sandboxed caller cannot redirect the request,
 * and the resolved secret, to an attacker-controlled host. Embedded URL
 * credentials (user:pass@) are rejected for the same reason.
 *
 * Shared by author-time validation and the runtime executor so the guarantee
 * holds even for definitions loaded from disk or authored before this check.
 */
export function resolveFixedOrigin(
  urlTemplate: string,
): { ok: true; origin: string } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(urlTemplate.replace(TEMPLATE_RE, TEMPLATE_SENTINEL));
  } catch {
    return { ok: false, reason: "must be a valid URL template" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, reason: "must be http or https" };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "URL must not embed credentials (user:pass@host)" };
  }
  if (u.hostname.includes(TEMPLATE_SENTINEL) || u.port.includes(TEMPLATE_SENTINEL)) {
    return {
      ok: false,
      reason:
        "template placeholders are not allowed in the URL origin (scheme/host/port) -- only in the path and query",
    };
  }
  return { ok: true, origin: u.origin };
}

/**
 * Return the distinct secret names referenced by a definition across URL,
 * headers, and body. Used by the executor to fetch only what's needed and
 * by tool_test to show a redacted preview.
 */
export function referencedSecretNames(def: DynamicToolDefinition): string[] {
  const names = new Set<string>();
  if (def.impl.kind !== "http") return [];
  const scan = (v: unknown) => {
    if (typeof v === "string") {
      for (const tok of extractTemplateTokens(v)) {
        if (tok.startsWith("secret:")) {
          const name = tok.slice("secret:".length);
          if (SECRET_NAME_RE.test(name)) names.add(name);
        }
      }
    } else if (Array.isArray(v)) {
      for (const x of v) scan(x);
    } else if (v && typeof v === "object") {
      for (const x of Object.values(v)) scan(x);
    }
  };
  scan(def.impl.url);
  scan(def.impl.headers ?? {});
  scan(def.impl.body ?? null);
  return Array.from(names).sort();
}
