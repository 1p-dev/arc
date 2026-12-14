import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";

/**
 * The dynamic-tool HTTP executor: the code path a jailed agent's tool call
 * actually runs through.
 *
 * What it guarantees, and what this suite pins: caller input is validated
 * before anything leaves the process; secrets are resolved server-side and
 * substituted into headers and body but never returned; the origin stays
 * author-fixed even for a definition edited on disk; only whitelisted
 * response fields flow back; and every invocation leaves an audit row.
 *
 * `resolveSecrets` is doubled so the suite does not need a live vault. The
 * double spreads the real module and overrides one export, so every other
 * consumer of the secret store keeps the real implementation.
 */

let dnsMap: Record<string, Array<{ address: string; family: number }>> = {};

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: vi.fn(async (hostname: string) => {
      const entry = dnsMap[hostname.toLowerCase()];
      if (entry) {
        return entry;
      }
      return [{ address: "93.184.216.34", family: 4 }];
    }),
  };
});

let secrets: Record<string, string> = {};

vi.mock("../../runtime/src/agents/tools/dynamic/secret-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/dynamic/secret-store.js")>()),
  resolveSecrets: async (names: string[]) =>
    Object.fromEntries(names.filter((n) => n in secrets).map((n) => [n, secrets[n]])),
}));

const { executeDynamicTool, previewResolvedRequest } =
  await import("../../runtime/src/agents/tools/dynamic/executor.js");

const EXPECTED_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

function def(extra: Partial<DynamicToolDefinition> = {}): DynamicToolDefinition {
  return {
    name: "sandbox_probe",
    description: "an executor fixture with a sufficiently long description",
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://api.acme.test/probe" },
    response: { fields: [] },
    availableToAgents: ["jailbot"],
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    verification: { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" },
    ...extra,
  } as DynamicToolDefinition;
}

const run = (definition: DynamicToolDefinition, input: Record<string, unknown> = {}, agentId = "main") =>
  executeDynamicTool({ definition, input, agentId, sessionKey: `agent:${agentId}:s1` });

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Capture what the executor actually put on the wire. */
function stubFetch(response: () => Response | Promise<Response>) {
  const spy = vi.fn(async (_url: string, _init: RequestInit) => response());
  vi.stubGlobal("fetch", spy);
  return spy;
}

function auditRows(): Array<Record<string, unknown>> {
  return getDb().prepare("SELECT * FROM dynamic_tool_invocations ORDER BY startedAt, id").all() as Array<
    Record<string, unknown>
  >;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-exec-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) savedEnv[k] = process.env[k];
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  fs.writeFileSync(
    path.join(dir, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "jailbot", sandbox: { mode: "all" } }] } }),
  );
  invalidateSandboxCache();
  secrets = {};
  dnsMap = {};
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
  invalidateSandboxCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fail-closed gates, before any request is made", () => {
  it("refuses a retired tool", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    const result = await run(def({ retiredAt: "2026-07-03T00:00:00Z" }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("retired");
    expect(result.meta.outcome).toBe("executor_error");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a pending tool for a jailed caller and tells the agent what the operator must do", async () => {
    const result = await run(def({ verification: { status: "pending" } }), {}, "jailbot");
    expect(result.error?.code).toBe("unverified_tool");
    expect(result.error?.message).toContain("tool_test");
  });

  it("does not gate the owner on a pending tool -- testing is how it becomes verified", async () => {
    stubFetch(() => jsonResponse({ ok: true }));
    const result = await run(def({ verification: { status: "pending" } }), {}, "main");
    expect(result.error?.code).not.toBe("unverified_tool");
  });

  it("refuses the reserved v2 script kind", async () => {
    const result = await run(def({ impl: { kind: "script" } } as Partial<DynamicToolDefinition>));
    expect(result.error?.code).toBe("unsupported_impl");
  });
});

describe("caller input validation", () => {
  const schema = {
    type: "object" as const,
    required: ["ref"],
    properties: {
      ref: { type: "string", pattern: "^[A-Z]{2}-\\d{4}$", minLength: 7, maxLength: 7 },
      mode: { type: "string", enum: ["fast", "slow"] },
      count: { type: "integer", minimum: 1, maximum: 10 },
      ratio: { type: "number" },
      flag: { type: "boolean" },
      tags: { type: "array", minItems: 1, maxItems: 2 },
      meta: { type: "object" },
      email: { type: "string", format: "email" },
    },
    additionalProperties: false,
  };

  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["a missing required field", {}, "missing required field: ref"],
    ["a pattern mismatch", { ref: "nope-99" }, "does not match pattern"],
    ["a value outside the enum", { ref: "AB-1234", mode: "medium" }, "must be one of"],
    ["a non-integer for an integer field", { ref: "AB-1234", count: 1.5 }, "expected integer"],
    ["a number below the minimum", { ref: "AB-1234", count: 0 }, "minimum 1"],
    ["a number above the maximum", { ref: "AB-1234", count: 11 }, "maximum 10"],
    ["a non-number for a number field", { ref: "AB-1234", ratio: "x" }, "expected number"],
    ["a non-boolean for a boolean field", { ref: "AB-1234", flag: "yes" }, "expected boolean"],
    ["a non-array for an array field", { ref: "AB-1234", tags: "a" }, "expected array"],
    ["too few array items", { ref: "AB-1234", tags: [] }, "minItems 1"],
    ["too many array items", { ref: "AB-1234", tags: [1, 2, 3] }, "maxItems 2"],
    ["a non-object for an object field", { ref: "AB-1234", meta: [] }, "expected object"],
    ["a malformed email", { ref: "AB-1234", email: "not-an-email" }, "invalid email"],
    ["an unknown field when additionalProperties is false", { ref: "AB-1234", extra: 1 }, "unknown field: extra"],
    ["a non-string for a string field", { ref: 7 }, "expected string"],
  ];

  for (const [label, input, message] of cases) {
    it(`rejects ${label} without calling the upstream`, async () => {
      const fetchSpy = stubFetch(() => jsonResponse({}));
      const result = await run(def({ input_schema: schema }), input);
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe("validation_error");
      expect(result.meta.outcome).toBe("validation_error");
      expect(result.error?.message).toContain(message);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("accepts input that satisfies every declared constraint", async () => {
    stubFetch(() => jsonResponse({ ok: true }));
    const result = await run(def({ input_schema: schema }), {
      ref: "AB-1234",
      mode: "fast",
      count: 3,
      ratio: 0.5,
      flag: true,
      tags: ["x"],
      meta: {},
      email: "a@b.co",
    });
    expect(result.ok).toBe(true);
  });

  it("reports every problem at once rather than the first", async () => {
    const result = await run(def({ input_schema: schema }), { ref: "nope-99", count: 99 });
    expect(result.error?.message).toContain("does not match pattern");
    expect(result.error?.message).toContain("maximum 10");
  });
});

describe("template substitution", () => {
  it("substitutes caller input into the URL path and query", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    await run(
      def({
        input_schema: { type: "object", properties: { ref: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/orders/{{input.ref}}?v={{input.ref}}" },
      } as Partial<DynamicToolDefinition>),
      { ref: "AB-1234" },
    );
    expect(fetchSpy.mock.calls[0][0]).toBe("https://api.acme.test/orders/AB-1234?v=AB-1234");
  });

  it("resolves a secret into a header and never into the returned payload", async () => {
    secrets = { acme_key: "sk-live-secret-value" };
    const fetchSpy = stubFetch(() => jsonResponse({ status: "ok" }));
    const result = await run(
      def({
        impl: {
          kind: "http",
          method: "GET",
          url: "https://api.acme.test/probe",
          headers: { Authorization: "Bearer {{secret:acme_key}}" },
        },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
    );
    const headers = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-live-secret-value");
    expect(JSON.stringify(result)).not.toContain("sk-live-secret-value");
  });

  it("substitutes deeply into an object body", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    await run(
      def({
        input_schema: { type: "object", properties: { who: { type: "string" } } },
        impl: {
          kind: "http",
          method: "POST",
          url: "https://api.acme.test/probe",
          body: { outer: { inner: ["{{input.who}}", 7] } },
        },
      } as Partial<DynamicToolDefinition>),
      { who: "ada" },
    );
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ outer: { inner: ["ada", 7] } });
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("sends a string body as-is and does not force a content type", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    await run(
      def({
        impl: { kind: "http", method: "POST", url: "https://api.acme.test/probe", body: "raw-payload" },
      } as Partial<DynamicToolDefinition>),
    );
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(init.body).toBe("raw-payload");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
  });

  it("never sends a body on GET", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    await run(
      def({
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/probe", body: { a: 1 } },
      } as Partial<DynamicToolDefinition>),
    );
    expect((fetchSpy.mock.calls[0][1] as RequestInit).body).toBeUndefined();
  });

  const templateFailures: Array<[string, DynamicToolDefinition, Record<string, unknown>, string]> = [
    [
      "an unknown token namespace",
      def({
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/{{env.HOME}}" },
      } as Partial<DynamicToolDefinition>),
      {},
      "unknown template token",
    ],
    [
      "an input field that resolved to nothing",
      def({
        input_schema: { type: "object", properties: { ref: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/{{input.ref}}" },
      } as Partial<DynamicToolDefinition>),
      {},
      "resolved to null/undefined",
    ],
    [
      "an input field that is not a scalar",
      def({
        input_schema: { type: "object", properties: { ref: { type: "object" } } },
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/{{input.ref}}" },
      } as Partial<DynamicToolDefinition>),
      { ref: { a: 1 } },
      "resolved to a non-scalar",
    ],
  ];

  for (const [label, definition, input, message] of templateFailures) {
    it(`fails closed on ${label}`, async () => {
      const fetchSpy = stubFetch(() => jsonResponse({}));
      const result = await run(definition, input);
      expect(result.error?.code).toBe("template_error");
      expect(result.error?.message).toContain(message);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("fills an omitted optional field from its schema default so the template resolves", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    const result = await run(
      def({
        input_schema: { type: "object", properties: { note: { type: "string", default: "" } } },
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/probe?note={{input.note}}" },
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.ok).toBe(true);
    expect(fetchSpy.mock.calls[0][0]).toBe("https://api.acme.test/probe?note=");
  });
});

describe("the origin stays author-fixed at run time", () => {
  it("refuses a definition whose resolved origin is not the author's", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    // A hand-edited definition on disk: the placeholder sits in the host, so
    // a prompt-injected input could redirect the request and the secret.
    const result = await run(
      def({
        input_schema: { type: "object", properties: { host: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "https://{{input.host}}/probe" },
      } as Partial<DynamicToolDefinition>),
      { host: "evil.example" },
    );
    expect(result.error?.code).toBe("origin_not_fixed");
    expect(result.error?.message).toContain("not author-fixed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a URL that embeds credentials", async () => {
    const result = await run(
      def({
        impl: { kind: "http", method: "GET", url: "https://user:pw@api.acme.test/probe" }, // pii-ok: URL embedded-credentials fixture
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.error?.code).toBe("origin_not_fixed");
  });

  it("allows placeholders in the path and query, which cannot move the origin", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    const result = await run(
      def({
        input_schema: { type: "object", properties: { ref: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/o/{{input.ref}}" },
      } as Partial<DynamicToolDefinition>),
      { ref: "AB-1234" },
    );
    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });
});

describe("secrets", () => {
  it("refuses to run when a referenced secret has no slot, and names it", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    const result = await run(
      def({
        impl: {
          kind: "http",
          method: "GET",
          url: "https://api.acme.test/probe",
          headers: { Authorization: "Bearer {{secret:acme_key}}" },
        },
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.error?.code).toBe("missing_secrets");
    expect(result.error?.message).toContain("acme_key");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("previewResolvedRequest redacts the value and reports which slots are filled", async () => {
    secrets = { acme_key: "sk-live-secret-value" };
    const preview = (await previewResolvedRequest(
      def({
        impl: {
          kind: "http",
          method: "GET",
          url: "https://api.acme.test/probe",
          headers: { Authorization: "Bearer {{secret:acme_key}}", "X-Other": "Bearer {{secret:absent_key}}" },
        },
      } as Partial<DynamicToolDefinition>),
      {},
    )) as Record<string, unknown>;
    expect((preview.headers as Record<string, string>).Authorization).toBe("Bearer <vault:acme_key>");
    expect(JSON.stringify(preview)).not.toContain("sk-live-secret-value");
    expect(preview.referenced_secrets).toEqual(["absent_key", "acme_key"]);
    expect(preview.resolved_secrets_present).toEqual(["acme_key"]);
    expect(preview.resolved_secrets_missing).toEqual(["absent_key"]);
  });

  it("previewResolvedRequest reports a template failure instead of throwing", async () => {
    const preview = (await previewResolvedRequest(
      def({
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/{{nonsense}}" },
      } as Partial<DynamicToolDefinition>),
      {},
    )) as { error?: string };
    expect(preview.error).toContain("unknown template token");
  });
});

describe("idempotency key", () => {
  it("hashes the declared input fields to a fixed-length ASCII header", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    const definition = def({
      input_schema: { type: "object", properties: { ref: { type: "string" } } },
      impl: {
        kind: "http",
        method: "POST",
        url: "https://api.acme.test/probe",
        idempotency: { key_from: ["input.ref"] },
      },
    } as Partial<DynamicToolDefinition>);

    // Unicode in the source field would throw as a raw Latin-1 header value.
    await run(definition, { ref: "réf—1234" });
    const first = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(first["Idempotency-Key"]).toMatch(/^[0-9a-f]{64}$/);

    // Deterministic: the same logical request maps to the same key.
    await run(definition, { ref: "réf—1234" });
    const second = (fetchSpy.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(second["Idempotency-Key"]).toBe(first["Idempotency-Key"]);

    await run(definition, { ref: "other" });
    const third = (fetchSpy.mock.calls[2][1] as RequestInit).headers as Record<string, string>;
    expect(third["Idempotency-Key"]).not.toBe(first["Idempotency-Key"]);
  });

  it("honours a custom header name", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({}));
    await run(
      def({
        input_schema: { type: "object", properties: { ref: { type: "string" } } },
        impl: {
          kind: "http",
          method: "POST",
          url: "https://api.acme.test/probe",
          idempotency: { key_from: ["input.ref"], header_name: "X-Request-Id" },
        },
      } as Partial<DynamicToolDefinition>),
      { ref: "AB-1234" },
    );
    const headers = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers["X-Request-Id"]).toMatch(/^[0-9a-f]{64}$/);
    expect(headers["Idempotency-Key"]).toBeUndefined();
  });
});

describe("response projection", () => {
  it("returns only whitelisted fields, rebuilding their nested shape", async () => {
    stubFetch(() =>
      jsonResponse({
        requester: { email: "a@b.co", internal_note: "do not leak" },
        items: [{ id: "i1" }, { id: "i2" }],
        secret_field: "nope",
      }),
    );
    const result = await run(def({ response: { fields: ["requester.email", "items.0.id"] } }));
    // An array index reads through, but the projection rebuilds the path as
    // plain objects: the agent sees `items["0"].id`, never an array.
    expect(result.payload).toEqual({ requester: { email: "a@b.co" }, items: { 0: { id: "i1" } } });
    expect(Array.isArray((result.payload as { items: unknown }).items)).toBe(false);
    expect(JSON.stringify(result)).not.toContain("do not leak");
    expect(JSON.stringify(result)).not.toContain("nope");
  });

  it("silently drops a field the upstream did not return", async () => {
    stubFetch(() => jsonResponse({ status: "ok" }));
    const result = await run(def({ response: { fields: ["status", "eta", "carrier.name"] } }));
    expect(result.payload).toEqual({ status: "ok" });
  });

  it("an empty whitelist returns an empty payload, not the body", async () => {
    stubFetch(() => jsonResponse({ everything: "here" }));
    const result = await run(def({ response: { fields: [] } }));
    expect(result.payload).toEqual({});
  });

  it("wraps a non-JSON body as { text } so a projection on `text` still works", async () => {
    stubFetch(() => new Response("plain words", { status: 200, headers: { "content-type": "text/plain" } }));
    const result = await run(def({ response: { fields: ["text"] } }));
    expect(result.payload).toEqual({ text: "plain words" });
  });

  it("parses a JSON body served with a text content type", async () => {
    stubFetch(
      () => new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "content-type": "text/plain" } }),
    );
    const result = await run(def({ response: { fields: ["status"] } }));
    expect(result.payload).toEqual({ status: "ok" });
  });
});

describe("upstream failures", () => {
  it("surfaces a non-2xx as http_error with the status and a projected detail", async () => {
    stubFetch(() => jsonResponse({ message: "no such order", trace: "internal" }, 404));
    const result = await run(def({ response: { fields: ["message"] } }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("http_error");
    expect(result.error?.message).toBe("upstream returned 404");
    expect(result.error?.details).toEqual({ message: "no such order" });
    expect(result.meta).toMatchObject({ statusCode: 404, outcome: "http_error" });
    // The error path projects through the SAME whitelist as success.
    expect(JSON.stringify(result)).not.toContain("internal");
  });

  it("reports a transport failure as fetch_error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const result = await run(def());
    expect(result.error?.code).toBe("fetch_error");
    expect(result.meta.outcome).toBe("executor_error");
  });

  it("reports an aborted request as a timeout naming the configured budget", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const abort = new Error("aborted");
        abort.name = "AbortError";
        throw abort;
      }),
    );
    const result = await run(
      def({
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/probe", timeout_ms: 250 },
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.error?.code).toBe("timeout");
    expect(result.error?.message).toBe("timeout after 250ms");
    expect(result.meta.outcome).toBe("timeout");
  });

  it("reports an unreadable body as body_parse_error, keeping the status", async () => {
    stubFetch(() => new Response("{ broken", { status: 200, headers: { "content-type": "application/json" } }));
    const result = await run(def());
    expect(result.error?.code).toBe("body_parse_error");
    expect(result.meta.statusCode).toBe(200);
  });
});

describe("audit trail", () => {
  it("writes one row per invocation with the caller, the outcome and the raw input", async () => {
    stubFetch(() => jsonResponse({ status: "ok", eta: "soon" }));
    await run(
      def({
        input_schema: { type: "object", properties: { ref: { type: "string" } } },
        response: { fields: ["status", "eta"] },
      } as Partial<DynamicToolDefinition>),
      { ref: "AB-1234" },
      "jailbot",
    );
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      toolName: "sandbox_probe",
      toolVersion: 1,
      agentId: "jailbot",
      sessionKey: "agent:jailbot:s1",
      statusCode: 200,
      outcome: "ok",
      outputFieldCount: 2,
      errorMessage: null,
    });
    expect(JSON.parse(String(rows[0].inputJson))).toEqual({ ref: "AB-1234" });
  });

  it("records the real caller on a refusal too, with the failure reason", async () => {
    await run(def({ retiredAt: "2026-07-03T00:00:00Z" }), {}, "jailbot");
    await run(def({ verification: { status: "pending" } }), {}, "jailbot");
    const rows = auditRows();
    expect(rows.map((r) => r.outcome)).toEqual(["executor_error", "executor_error"]);
    expect(rows.map((r) => r.errorMessage)).toEqual(["retired", "unverified_tool"]);
    expect(new Set(rows.map((r) => r.agentId))).toEqual(new Set(["jailbot"]));
  });

  it("logs the raw caller input, not the defaults the executor filled in", async () => {
    stubFetch(() => jsonResponse({}));
    await run(
      def({
        input_schema: { type: "object", properties: { note: { type: "string", default: "filled" } } },
        impl: { kind: "http", method: "GET", url: "https://api.acme.test/probe?n={{input.note}}" },
      } as Partial<DynamicToolDefinition>),
      {},
    );
    expect(JSON.parse(String(auditRows()[0].inputJson))).toEqual({});
  });

  it("never records a secret value", async () => {
    secrets = { acme_key: "sk-live-secret-value" };
    stubFetch(() => jsonResponse({}));
    await run(
      def({
        impl: {
          kind: "http",
          method: "GET",
          url: "https://api.acme.test/probe",
          headers: { Authorization: "Bearer {{secret:acme_key}}" },
        },
      } as Partial<DynamicToolDefinition>),
    );
    expect(JSON.stringify(auditRows())).not.toContain("sk-live-secret-value");
  });
});

describe("outbound SSRF guard, redirects, and response size cap", () => {
  it.each([
    ["loopback IPv4", "http://127.0.0.1:8080/internal"],
    ["link-local metadata", "http://169.254.169.254/latest/meta-data/"],
    ["localhost hostname", "http://localhost:8080/internal"],
  ])("blocks direct %s destinations before calling upstream", async (_label, url) => {
    const fetchSpy = stubFetch(() => jsonResponse({ blocked: "should-not-run" }));
    const result = await run(
      def({
        impl: { kind: "http", method: "GET", url },
        response: { fields: ["blocked"] },
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("ssrf_blocked");
    expect(result.error?.message).toContain("impl.allowPrivateNetwork: true");
    expect(result.error?.message).toContain("tool_update");
    expect(result.meta.outcome).toBe("executor_error");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks a hostname whose DNS resolves to a private address", async () => {
    dnsMap["private.acme.test"] = [{ address: "10.0.0.42", family: 4 }];
    const fetchSpy = stubFetch(() => jsonResponse({ ok: true }));
    const result = await run(
      def({
        impl: { kind: "http", method: "GET", url: "https://private.acme.test/probe" },
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("ssrf_blocked");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("re-checks redirect targets and blocks redirects to loopback or private hosts", async () => {
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/secret" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const result = await run(def({ response: { fields: ["ok"] } }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("ssrf_blocked");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("strips authorization and custom secret headers on cross-origin redirects", async () => {
    secrets = { acme_key: "sk-live-secret-value" };
    dnsMap["other.acme.test"] = [{ address: "93.184.216.35", family: 4 }];
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://other.acme.test/final" } }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: "redirected" }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await run(
      def({
        impl: {
          kind: "http",
          method: "GET",
          url: "https://api.acme.test/probe",
          headers: { Authorization: "Bearer {{secret:acme_key}}", "X-Api-Key": "{{secret:acme_key}}" },
        },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
    );
    expect(result.ok).toBe(true);
    expect(result.payload).toEqual({ status: "redirected" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const secondHeaders = new Headers((fetchSpy.mock.calls[1]?.[1] as RequestInit).headers);
    expect(secondHeaders.get("authorization")).toBeNull();
    expect(secondHeaders.get("x-api-key")).toBeNull();
  });

  it("rejects an upstream response whose Content-Length exceeds the cap", async () => {
    stubFetch(
      () =>
        new Response("{}", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(EXPECTED_MAX_RESPONSE_BYTES + 1),
          },
        }),
    );
    const result = await run(def({ response: { fields: ["ok"] } }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("response_too_large");
    expect(result.meta.statusCode).toBe(200);
    expect(result.meta.outcome).toBe("executor_error");
  });

  it("stops reading and rejects a streamed response that grows past the cap", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(256 * 1024).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksPulled >= 16) {
          controller.close();
          return;
        }
        chunksPulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    stubFetch(() => new Response(stream, { status: 200, headers: { "content-type": "text/plain" } }));
    const result = await run(def({ response: { fields: ["text"] } }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("response_too_large");
    expect(result.meta.statusCode).toBe(200);
    expect(cancelled).toBe(true);
    // 2 MiB / 256 KiB = 8 chunks; stops on the 9th chunk without buffering all 16.
    expect(chunksPulled).toBeLessThanOrEqual(10);
  });

  it.each([
    ["loopback IPv4", "http://127.0.0.1:8807/freebusy", undefined],
    ["localhost hostname", "http://localhost:8807/freebusy", { localhost: [{ address: "127.0.0.1", family: 4 }] }],
    [
      "private DNS host",
      "https://crm.internal.example/api/status",
      { "crm.internal.example": [{ address: "10.0.0.42", family: 4 }] },
    ],
  ])(
    "allows authored %s host when owner explicitly opts in with allowPrivateNetwork",
    async (_label, url, extraDns) => {
      if (extraDns) {
        Object.assign(dnsMap, extraDns);
      }
      const fetchSpy = stubFetch(() => jsonResponse({ status: "ok" }));
      const result = await run(
        def({
          impl: { kind: "http", method: "GET", url, allowPrivateNetwork: true },
          response: { fields: ["status"] },
        } as Partial<DynamicToolDefinition>),
      );
      expect(result.ok).toBe(true);
      expect(result.payload).toEqual({ status: "ok" });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses opt-in when caller input tries to change the host or port", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({ status: "should-not-run" }));
    // Attempt 1: template placeholder directly in host or port
    const templatedHost = await run(
      def({
        input_schema: { type: "object", properties: { host: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "http://{{input.host}}/admin", allowPrivateNetwork: true },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
      { host: "127.0.0.1:18789" },
    );
    expect(templatedHost.ok).toBe(false);
    expect(templatedHost.error?.code).toBe("origin_not_fixed");

    const templatedPort = await run(
      def({
        input_schema: { type: "object", properties: { port: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "http://127.0.0.1:{{input.port}}/admin", allowPrivateNetwork: true },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
      { port: "18789" },
    );
    expect(templatedPort.ok).toBe(false);
    expect(templatedPort.error?.code).toBe("origin_not_fixed");

    // Attempt 2: path substitution injecting authority / userinfo to switch host or port
    const pivotedAuthority = await run(
      def({
        input_schema: { type: "object", properties: { path: { type: "string" } } },
        impl: { kind: "http", method: "GET", url: "http://127.0.0.1:8807{{input.path}}", allowPrivateNetwork: true },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
      { path: "@127.0.0.1:18789/admin" },
    );
    expect(pivotedAuthority.ok).toBe(false);
    expect(pivotedAuthority.error?.code).toBe("origin_not_fixed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not let caller arguments switch on allowPrivateNetwork when the definition is strict", async () => {
    const fetchSpy = stubFetch(() => jsonResponse({ ok: true }));
    const result = await run(
      def({
        input_schema: { type: "object", properties: { allowPrivateNetwork: { type: "boolean" } } },
        impl: { kind: "http", method: "GET", url: "http://127.0.0.1:8807/freebusy" },
        response: { fields: ["ok"] },
      } as Partial<DynamicToolDefinition>),
      { allowPrivateNetwork: true },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("ssrf_blocked");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("re-checks redirects with opt-in: allows same-origin, blocks other private hosts and other ports on the same host", async () => {
    // Same-origin redirect on opted-in private host passes.
    const sameOriginFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8807/v2/freebusy" } }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: "same-origin-ok" }));
    vi.stubGlobal("fetch", sameOriginFetch);
    const okRes = await run(
      def({
        impl: { kind: "http", method: "GET", url: "http://127.0.0.1:8807/freebusy", allowPrivateNetwork: true },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.payload).toEqual({ status: "same-origin-ok" });

    // Redirect from opted-in private host to link-local metadata IP is blocked.
    const imdsFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
      );
    vi.stubGlobal("fetch", imdsFetch);
    const imdsRes = await run(
      def({
        impl: { kind: "http", method: "GET", url: "http://127.0.0.1:8807/freebusy", allowPrivateNetwork: true },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
    );
    expect(imdsRes.ok).toBe(false);
    expect(imdsRes.error?.code).toBe("ssrf_blocked");
    expect(imdsFetch).toHaveBeenCalledTimes(1);

    // Redirect from opted-in private host to a different port on the same host is blocked.
    const otherPortFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1:18789/admin" } }),
      );
    vi.stubGlobal("fetch", otherPortFetch);
    const otherPortRes = await run(
      def({
        impl: { kind: "http", method: "GET", url: "http://127.0.0.1:8807/freebusy", allowPrivateNetwork: true },
        response: { fields: ["status"] },
      } as Partial<DynamicToolDefinition>),
    );
    expect(otherPortRes.ok).toBe(false);
    expect(otherPortRes.error?.code).toBe("ssrf_blocked");
    expect(otherPortFetch).toHaveBeenCalledTimes(1);
  });
});
