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
 * unit tests can import it without pulling in the DB or filesystem, and so
 * the plugin-sdk seam that serves it stays a leaf.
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
      /**
       * Explicit owner opt-in allowing this tool to reach a private, loopback,
       * or local-network host written in `url`. Applies only to the author-fixed
       * scheme, host, and port; callers cannot set or widen it, and redirects
       * to other private hosts or ports remain blocked.
       */
      allowPrivateNetwork?: boolean;
    }
  | {
      /**
       * Alias: wrap an EXISTING platform tool. No HTTP, no shim process, no
       * per-tool secret -- the target executes in-process under the owner's
       * capability; the caller only ever reaches the narrowed schema below.
       * The target must be on the alias-target allowlist (author-time and
       * call-time enforced): never exec/vault/serve_file-class tools.
       */
      kind: "alias";
      /** Registered tool name to invoke (must be alias-allowlisted). */
      target: string;
      /**
       * Author-fixed arguments for the target. Pinned always wins -- a caller
       * input mapped onto the same target parameter is ignored.
       */
      pinned?: Record<string, unknown>;
      /**
       * Caller-input -> target-parameter name mapping. Only mapped inputs
       * reach the target; unmapped caller fields are dropped. A missing map
       * entry for an input field is an author choice, not an error.
       */
      map?: Record<string, string>;
      /** Wall-clock timeout in ms. Defaults to 20000 if omitted. */
      timeout_ms?: number;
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
    if (def.input_schema.type !== "object") {
      add("input_schema.type", "must be 'object'");
    }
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
      if (!origin.ok) {
        add("impl.url", origin.reason);
      }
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
          if (typeof v !== "string") {
            add(`impl.headers.${k}`, "header value must be a string");
          }
        }
      }
    }
    if (h.idempotency !== undefined) {
      if (!h.idempotency.key_from || !Array.isArray(h.idempotency.key_from) || h.idempotency.key_from.length === 0) {
        add("impl.idempotency.key_from", "must be a non-empty array of input field paths");
      }
    }
    if (h.allowPrivateNetwork !== undefined && typeof h.allowPrivateNetwork !== "boolean") {
      add("impl.allowPrivateNetwork", "must be a boolean");
    }
    // Input values may not flow into the URL origin or be used as full headers --
    // only specific substitution points (path, body). We check templating paths.
    // Guarded on a string URL: this scan used to run unconditionally, so a
    // definition whose `impl.url` was missing or not a string reached
    // `String.prototype.matchAll` on it and raised a TypeError instead of
    // returning the `impl.url` issue three lines above.
    if (typeof h.url === "string") {
      for (const tok of extractTemplateTokens(h.url)) {
        if (tok.startsWith("secret:")) {
          // secrets in URL would leak into logs; reject.
          add("impl.url", `secret reference '{{${tok}}}' not allowed in URL -- put in headers`);
        }
      }
    }
  } else if (def.impl.kind === "alias") {
    const a = def.impl;
    // Prototype-clobbering key names are rejected outright: as pinned keys or
    // map targets they would silently vanish at JSON serialization (or swap a
    // local prototype) instead of reaching the target -- always an author bug.
    const forbiddenKey = (k: string) => k === "__proto__" || k === "constructor" || k === "prototype";
    if (typeof a.target !== "string" || !NAME_RE.test(a.target)) {
      add("impl.target", "must be a registered tool name (snake_case)");
    }
    if (a.pinned !== undefined && (typeof a.pinned !== "object" || a.pinned === null || Array.isArray(a.pinned))) {
      add("impl.pinned", "must be an object of author-fixed target arguments");
    } else if (a.pinned) {
      for (const k of Object.keys(a.pinned)) {
        if (forbiddenKey(k)) {
          add(`impl.pinned.${k}`, "forbidden key name");
        }
      }
    }
    if (a.map !== undefined) {
      if (typeof a.map !== "object" || a.map === null || Array.isArray(a.map)) {
        add("impl.map", "must be an object mapping input field -> target parameter name");
      } else {
        for (const [from, to] of Object.entries(a.map)) {
          if (typeof to !== "string" || !to) {
            add(`impl.map.${from}`, "target parameter name must be a non-empty string");
          } else if (forbiddenKey(to) || forbiddenKey(from)) {
            add(`impl.map.${from}`, "forbidden key name");
          }
          if (a.pinned && Object.prototype.hasOwnProperty.call(a.pinned, to)) {
            add(`impl.map.${from}`, `maps onto pinned target parameter '${to}' -- pinned always wins, remove one`);
          }
        }
      }
    }
    if (a.timeout_ms !== undefined) {
      if (typeof a.timeout_ms !== "number" || a.timeout_ms < 100 || a.timeout_ms > 120_000) {
        add("impl.timeout_ms", "must be a number in [100, 120000]");
      }
    }
    // Template tokens make no sense in alias defs: pinned values are literals,
    // caller input flows only through `map`. Reject to avoid author confusion.
    const scanTemplates = (v: unknown, path: string) => {
      if (typeof v === "string" && extractTemplateTokens(v).length > 0) {
        add(
          path,
          "template placeholders are not supported in alias impls (pinned values are literals; use `map` for caller input)",
        );
      } else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          scanTemplates(x, `${path}.${k}`);
        }
      }
    };
    scanTemplates(a.pinned ?? {}, "impl.pinned");
  } else if (def.impl.kind === "script") {
    add("impl.kind", "script handlers are reserved; not supported in v1");
  } else {
    add("impl.kind", "must be 'http' or 'alias'");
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

// ── Alias helpers ────────────────────────────────────────────────────

/**
 * Build the target tool's arguments for an alias impl: mapped caller inputs
 * first, then pinned values on top (pinned ALWAYS wins -- callers can never
 * override an author-fixed argument). Unmapped caller fields are dropped and
 * reported so previews/tests can show the author what never reaches the
 * target. Pure -- no I/O.
 */
export function buildAliasArgs(
  impl: { pinned?: Record<string, unknown>; map?: Record<string, string> },
  effectiveInput: Record<string, unknown>,
): { args: Record<string, unknown>; dropped: string[] } {
  const args: Record<string, unknown> = {};
  const dropped: string[] = [];
  const map = impl.map ?? {};
  const pinned = impl.pinned ?? {};
  for (const [from, to] of Object.entries(map)) {
    if (from in effectiveInput && !Object.prototype.hasOwnProperty.call(pinned, to)) {
      args[to] = effectiveInput[from];
    }
  }
  for (const key of Object.keys(effectiveInput)) {
    if (!(key in map)) {
      dropped.push(key);
    }
  }
  Object.assign(args, pinned);
  return { args, dropped: dropped.toSorted() };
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
export function resolveFixedOrigin(urlTemplate: string): { ok: true; origin: string } | { ok: false; reason: string } {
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
  if (def.impl.kind !== "http") {
    return [];
  }
  const scan = (v: unknown) => {
    if (typeof v === "string") {
      for (const tok of extractTemplateTokens(v)) {
        if (tok.startsWith("secret:")) {
          const name = tok.slice("secret:".length);
          if (SECRET_NAME_RE.test(name)) {
            names.add(name);
          }
        }
      }
    } else if (Array.isArray(v)) {
      for (const x of v) {
        scan(x);
      }
    } else if (v && typeof v === "object") {
      for (const x of Object.values(v)) {
        scan(x);
      }
    }
  };
  scan(def.impl.url);
  scan(def.impl.headers ?? {});
  scan(def.impl.body ?? null);
  return Array.from(names).toSorted();
}
