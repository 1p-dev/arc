import { describe, expect, it } from "vitest";
import { assertNoCredentialFields, ProviderWriteSchema } from "./schema.js";

describe("assertNoCredentialFields", () => {
  it("accepts a clean connection payload (labels + non-secret headers)", () => {
    expect(() =>
      assertNoCredentialFields({
        id: "m5",
        type: "openai_compat",
        baseUrl: "http://host/v1",
        meta: { label: "M5", headers: { "X-Request-Id": "abc" } },
      }),
    ).not.toThrow();
  });

  it.each([
    "apiKey",
    "api_key",
    "X-Api-Key",
    "authToken",
    "Authorization",
    "secret",
    "clientSecret",
    "password",
    "accessKey",
    "privateKey",
    "bearerToken",
  ])("rejects credential key %s at the top level", (key) => {
    expect(() => assertNoCredentialFields({ [key]: "value" })).toThrow(/credential field/i);
  });

  it("rejects a credential buried in meta.headers, naming its path", () => {
    expect(() =>
      assertNoCredentialFields({ meta: { headers: { Authorization: "Bearer x" } } }),
    ).toThrow(/provider\.meta\.headers\.Authorization/);
  });

  it("rejects a credential nested inside an array", () => {
    expect(() => assertNoCredentialFields({ list: [{ token: "t" }] })).toThrow(/credential field/i);
  });

  it("does not flag benign lookalike keys", () => {
    expect(() =>
      assertNoCredentialFields({ author: "a", keyword: "k", description: "d" }),
    ).not.toThrow();
  });
});

describe("ProviderWriteSchema", () => {
  it("accepts a valid connection record", () => {
    const result = ProviderWriteSchema.safeParse({
      id: "m5",
      type: "openai_compat",
      baseUrl: "http://host/v1",
      api: "openai-completions",
      enabled: true,
      discovery: true,
      meta: { label: "M5" },
    });
    expect(result.success).toBe(true);
  });

  it("requires id and type", () => {
    expect(ProviderWriteSchema.safeParse({ id: "m5" }).success).toBe(false);
    expect(ProviderWriteSchema.safeParse({ type: "openai" }).success).toBe(false);
  });

  it("rejects unknown top-level keys (strict) -- apiKey and models cannot enter", () => {
    expect(ProviderWriteSchema.safeParse({ id: "m5", type: "openai", apiKey: "x" }).success).toBe(
      false,
    );
    expect(ProviderWriteSchema.safeParse({ id: "m5", type: "openai", models: [] }).success).toBe(
      false,
    );
  });
});
