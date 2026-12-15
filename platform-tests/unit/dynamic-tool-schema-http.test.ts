import { describe, expect, it } from "vitest";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import {
  extractTemplateTokens,
  referencedSecretNames,
  resolveFixedOrigin,
  validateDefinition,
} from "../../runtime/src/agents/tools/dynamic/schema.js";

/**
 * Author-time validation of an `impl.kind: "http"` dynamic tool.
 *
 * This is the first of the two gates that keep a dynamic tool safe (the
 * executor re-checks the load-bearing ones at call time, because definitions
 * come off disk and can be hand-edited). The rules with a security reason
 * behind them: the origin must be author-fixed so a prompt-injected input
 * cannot redirect a secret-bearing request, and a `{{secret:}}` reference is
 * refused in the URL because URLs end up in access logs.
 *
 * The alias branch is pinned by `dynamic-tool-alias.test.ts`.
 */

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "sandbox_order_lookup",
    description: "Look up an ACME order by its reference for a customer.",
    input_schema: { type: "object", properties: { ref: { type: "string" } } },
    impl: { kind: "http", method: "GET", url: "https://api.acme.test/orders/{{input.ref}}" },
    response: { fields: ["status"] },
    availableToAgents: ["jailbot"],
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    ...overrides,
  };
}

const issuePaths = (input: unknown) =>
  validateDefinition(input)
    .issues.map((i) => i.path)
    .sort();
const issueFor = (input: unknown, path: string) =>
  validateDefinition(input).issues.find((i) => i.path === path)?.message ?? "";

describe("a well-formed http definition", () => {
  it("validates with no issues", () => {
    expect(validateDefinition(base())).toEqual({ valid: true, issues: [] });
  });

  it("accepts every allowed method and both schemes", () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      expect(validateDefinition(base({ impl: { kind: "http", method, url: "https://api.acme.test/x" } })).valid).toBe(
        true,
      );
    }
    expect(
      validateDefinition(base({ impl: { kind: "http", method: "GET", url: "http://api.acme.test/x" } })).valid,
    ).toBe(true);
  });
});

describe("the shape of the definition", () => {
  it("refuses anything that is not an object", () => {
    for (const input of [null, undefined, "x", 7, []]) {
      const result = validateDefinition(input);
      // An array passes typeof object; it fails on its missing fields instead.
      expect(result.valid).toBe(false);
    }
    expect(validateDefinition(null).issues[0].message).toBe("definition must be an object");
  });

  const badNames = ["Order_Lookup", "1order", "ab", "order-lookup", "order lookup", "", "ORDER"];
  for (const name of badNames) {
    it(`refuses the tool name '${name}'`, () => {
      expect(issueFor(base({ name }), "name")).toContain("snake_case");
    });
  }

  it("accepts a snake_case name of three to sixty-four characters", () => {
    expect(validateDefinition(base({ name: "abc" })).valid).toBe(true);
    expect(validateDefinition(base({ name: `a${"b".repeat(63)}` })).valid).toBe(true);
    expect(validateDefinition(base({ name: `a${"b".repeat(64)}` })).valid).toBe(false);
  });

  it("insists on a description the model can act on", () => {
    expect(issueFor(base({ description: "too short" }), "description")).toContain("non-trivial");
    expect(issueFor(base({ description: "          " }), "description")).toContain("non-trivial");
    expect(validateDefinition(base({ description: "0123456789" })).valid).toBe(true);
  });

  it("requires a label to be a string when present", () => {
    expect(issuePaths(base({ label: 7 }))).toContain("label");
    expect(validateDefinition(base({ label: "Order lookup" })).valid).toBe(true);
  });

  it("requires an object input schema with a properties map", () => {
    expect(issuePaths(base({ input_schema: undefined }))).toEqual(["input_schema"]);
    expect(issuePaths(base({ input_schema: { type: "array", properties: {} } }))).toEqual(["input_schema.type"]);
    expect(issuePaths(base({ input_schema: { type: "object" } }))).toEqual(["input_schema.properties"]);
    expect(issuePaths(base({ input_schema: { type: "object", properties: {}, required: "ref" } }))).toEqual([
      "input_schema.required",
    ]);
  });

  it("requires a response projection that is a list of paths", () => {
    expect(issuePaths(base({ response: undefined }))).toEqual(["response"]);
    expect(issuePaths(base({ response: { fields: "status" } }))).toEqual(["response.fields"]);
    // An empty whitelist is legal: it returns nothing to the caller.
    expect(validateDefinition(base({ response: { fields: [] } })).valid).toBe(true);
  });

  it("requires at least one targeting entry", () => {
    expect(issuePaths(base({ availableToAgents: undefined, availableToGroups: undefined }))).toEqual([
      "availableToAgents|availableToGroups",
    ]);
    expect(issuePaths(base({ availableToAgents: [], availableToGroups: [] }))).toEqual([
      "availableToAgents|availableToGroups",
    ]);
    expect(validateDefinition(base({ availableToAgents: undefined, availableToGroups: ["support"] })).valid).toBe(true);
    expect(issuePaths(base({ availableToAgents: "jailbot" }))).toContain("availableToAgents");
    expect(issuePaths(base({ availableToGroups: "support" }))).toContain("availableToGroups");
  });
});

describe("the http implementation", () => {
  it("requires an impl", () => {
    expect(issuePaths(base({ impl: undefined }))).toEqual(["impl"]);
  });

  it("refuses an unknown or reserved impl kind", () => {
    expect(issueFor(base({ impl: { kind: "grpc" } }), "impl.kind")).toContain("must be 'http' or 'alias'");
    expect(issueFor(base({ impl: { kind: "script" } }), "impl.kind")).toContain("reserved");
  });

  it("refuses a method outside the allowed set", () => {
    expect(
      issueFor(base({ impl: { kind: "http", method: "TRACE", url: "https://a.test/x" } }), "impl.method"),
    ).toContain("GET, POST, PUT, PATCH, DELETE");
  });

  it("requires a non-empty URL", () => {
    expect(issueFor(base({ impl: { kind: "http", method: "GET", url: "" } }), "impl.url")).toContain("required");
  });

  it("reports an impl.url issue when the URL is missing or not a string, rather than throwing", () => {
    // This asserted `toThrow(TypeError)` until the fix: the URL-token scan ran
    // unconditionally, outside the `else` that guards it, so a non-string URL
    // reached `String.prototype.matchAll` and raised. Both shapes fail closed,
    // so no tenant lost protection either way; the author now gets the issue
    // list every other malformed definition gets.
    for (const impl of [
      { kind: "http", method: "GET" },
      { kind: "http", method: "GET", url: 7 },
      { kind: "http", method: "GET", url: null },
      { kind: "http", method: "GET", url: {} },
    ]) {
      const result = validateDefinition(base({ impl }));
      expect(result.valid).toBe(false);
      expect(issueFor(base({ impl }), "impl.url")).toContain("required non-empty string");
    }
  });

  it("still refuses a secret in the URL once the URL is a string again", () => {
    // The guard must not have turned the secret-in-URL check off for the
    // definitions that do carry a URL.
    expect(
      issueFor(
        base({ impl: { kind: "http", method: "GET", url: "https://a.test/x?k={{secret:acme_key}}" } }),
        "impl.url",
      ),
    ).toContain("not allowed in URL");
  });

  it("bounds the timeout to a sane window", () => {
    const withTimeout = (timeout_ms: unknown) =>
      base({ impl: { kind: "http", method: "GET", url: "https://a.test/x", timeout_ms } });
    expect(issuePaths(withTimeout(99))).toEqual(["impl.timeout_ms"]);
    expect(issuePaths(withTimeout(120_001))).toEqual(["impl.timeout_ms"]);
    expect(issuePaths(withTimeout("500"))).toEqual(["impl.timeout_ms"]);
    expect(validateDefinition(withTimeout(100)).valid).toBe(true);
    expect(validateDefinition(withTimeout(120_000)).valid).toBe(true);
  });

  it("requires headers to be a flat map of strings", () => {
    const withHeaders = (headers: unknown) =>
      base({ impl: { kind: "http", method: "GET", url: "https://a.test/x", headers } });
    expect(issuePaths(withHeaders([]))).toEqual(["impl.headers"]);
    expect(issuePaths(withHeaders("x"))).toEqual(["impl.headers"]);
    expect(issuePaths(withHeaders({ "X-N": 7 }))).toEqual(["impl.headers.X-N"]);
    expect(validateDefinition(withHeaders({ Authorization: "Bearer {{secret:k}}" })).valid).toBe(true);
  });

  it("requires an idempotency key to name at least one input field", () => {
    const withIdem = (idempotency: unknown) =>
      base({ impl: { kind: "http", method: "POST", url: "https://a.test/x", idempotency } });
    expect(issuePaths(withIdem({ key_from: [] }))).toEqual(["impl.idempotency.key_from"]);
    expect(issuePaths(withIdem({}))).toEqual(["impl.idempotency.key_from"]);
    expect(validateDefinition(withIdem({ key_from: ["input.ref"] })).valid).toBe(true);
  });

  it("validates allowPrivateNetwork as an optional boolean", () => {
    const withPrivate = (allowPrivateNetwork: unknown) =>
      base({ impl: { kind: "http", method: "GET", url: "http://127.0.0.1:8807/x", allowPrivateNetwork } });
    expect(issuePaths(withPrivate("true"))).toEqual(["impl.allowPrivateNetwork"]);
    expect(issuePaths(withPrivate(1))).toEqual(["impl.allowPrivateNetwork"]);
    expect(validateDefinition(withPrivate(true)).valid).toBe(true);
    expect(validateDefinition(withPrivate(false)).valid).toBe(true);
    expect(validateDefinition(withPrivate(undefined)).valid).toBe(true);
  });
});

describe("secrets never go in the URL", () => {
  it("refuses a secret reference in the URL, because URLs reach access logs", () => {
    const message = issueFor(
      base({ impl: { kind: "http", method: "GET", url: "https://a.test/x?key={{secret:acme_key}}" } }),
      "impl.url",
    );
    expect(message).toContain("not allowed in URL");
    expect(message).toContain("headers");
  });

  it("allows a caller-input placeholder in the same position", () => {
    expect(
      validateDefinition(base({ impl: { kind: "http", method: "GET", url: "https://a.test/x?q={{input.ref}}" } }))
        .valid,
    ).toBe(true);
  });
});

describe("resolveFixedOrigin", () => {
  it("returns the origin of a template whose authority is literal", () => {
    expect(resolveFixedOrigin("https://api.acme.test/orders/{{input.ref}}")).toEqual({
      ok: true,
      origin: "https://api.acme.test",
    });
    expect(resolveFixedOrigin("http://api.acme.test:8080/x?y={{input.z}}")).toEqual({
      ok: true,
      origin: "http://api.acme.test:8080",
    });
  });

  const rejections: Array<[string, string, string]> = [
    ["a placeholder in the host", "https://{{input.host}}/x", "not allowed in the URL origin"],
    // The sentinel is alphanumeric, so it is legal in a host but not in a
    // port: a templated port fails at URL parsing rather than at the origin
    // check. Different reason, same fail-closed answer.
    ["a placeholder in the port", "https://api.acme.test:{{input.port}}/x", "must be a valid URL template"],
    ["embedded credentials", "https://user:pw@api.acme.test/x", "must not embed credentials"],
    ["a non-http scheme", "ftp://api.acme.test/x", "must be http or https"],
    ["a file URL", "file:///etc/passwd", "must be http or https"],
    ["something that is not a URL", "not a url at all", "must be a valid URL template"],
  ];

  for (const [label, url, reason] of rejections) {
    it(`refuses ${label}`, () => {
      const result = resolveFixedOrigin(url);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.reason).toContain(reason);
    });
  }

  it("refuses a placeholder that would swallow the whole authority", () => {
    // `{{input.everything}}` in the scheme position must not resolve to a
    // usable origin, or a caller could name their own host.
    expect(resolveFixedOrigin("{{input.everything}}/x").ok).toBe(false);
  });
});

describe("referencedSecretNames", () => {
  const def = (impl: Record<string, unknown>) => ({ ...base({ impl }), impl }) as unknown as DynamicToolDefinition;

  it("collects names from the URL, headers and body, sorted and de-duplicated", () => {
    expect(
      referencedSecretNames(
        def({
          kind: "http",
          method: "POST",
          url: "https://a.test/{{secret:zeta_key}}",
          headers: { Authorization: "Bearer {{secret:acme_key}}", "X-Alt": "{{secret:acme_key}}" },
          body: { nested: ["{{secret:body_key}}"], other: "{{input.ref}}" },
        }),
      ),
    ).toEqual(["acme_key", "body_key", "zeta_key"]);
  });

  it("ignores names that could never be a valid slot", () => {
    expect(
      referencedSecretNames(
        def({
          kind: "http",
          method: "GET",
          url: "https://a.test/x",
          headers: { A: "{{secret:Bad_Name}}", B: "{{secret:}}", C: "{{secret:a}}", D: "{{secret:ok_name}}" },
        }),
      ),
    ).toEqual(["ok_name"]);
  });

  it("returns nothing for a non-http impl", () => {
    expect(referencedSecretNames(def({ kind: "alias", target: "env_info" }))).toEqual([]);
    expect(referencedSecretNames(def({ kind: "script", allowed_secrets: ["acme_key"] }))).toEqual([]);
  });

  it("returns an empty list when nothing is referenced", () => {
    expect(referencedSecretNames(def({ kind: "http", method: "GET", url: "https://a.test/x" }))).toEqual([]);
  });
});

describe("extractTemplateTokens", () => {
  it("returns each token trimmed, in order, including repeats", () => {
    expect(extractTemplateTokens("a{{ input.x }}b{{secret:y}}c{{input.x}}")).toEqual([
      "input.x",
      "secret:y",
      "input.x",
    ]);
  });

  it("returns nothing for a plain string", () => {
    expect(extractTemplateTokens("no placeholders here")).toEqual([]);
  });
});
