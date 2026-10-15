import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProbeTarget, probeProviderConnection } from "./probe.js";

describe("buildProbeTarget", () => {
  it("probes the native Ollama root for type ollama (strips /v1)", () => {
    expect(buildProbeTarget({ type: "ollama", baseUrl: "http://host:11434/v1" })).toEqual({
      url: "http://host:11434/api/tags",
      kind: "ollama",
    });
  });

  it("probes /models for openai-compatible providers", () => {
    expect(buildProbeTarget({ type: "openai_compat", baseUrl: "http://host:8000/v1/" })).toEqual({
      url: "http://host:8000/v1/models",
      kind: "openai-compatible",
    });
  });

  it("treats cloud-ollama as openai-compatible, NOT native ollama", () => {
    expect(buildProbeTarget({ type: "cloud-ollama", baseUrl: "https://cloud/v1" })?.kind).toBe("openai-compatible");
  });

  it("has nothing to GET for Amazon Bedrock, whose runtime endpoint has no /models", () => {
    expect(
      buildProbeTarget({ type: "amazon-bedrock", baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com" }),
    ).toBeNull();
    expect(
      buildProbeTarget({
        type: "custom",
        api: "bedrock-converse-stream",
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      }),
    ).toBeNull();
  });

  it("returns null for a curated provider with no operator endpoint", () => {
    expect(buildProbeTarget({ type: "anthropic" })).toBeNull();
  });

  it("falls back to the default Ollama base when none is set", () => {
    const target = buildProbeTarget({ type: "ollama" });
    expect(target?.kind).toBe("ollama");
    expect(target?.url.endsWith("/api/tags")).toBe(true);
  });
});

describe("probeProviderConnection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports a model count on a 200 list response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }), { status: 200 })),
    );
    const result = await probeProviderConnection({
      type: "openai_compat",
      baseUrl: "http://host/v1",
    });
    expect(result).toMatchObject({ reachable: true, status: 200, modelCount: 2 });
  });

  it("counts the Ollama tags list shape", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ models: [{ name: "a" }] }), { status: 200 })),
    );
    const result = await probeProviderConnection({ type: "ollama", baseUrl: "http://host:11434" });
    expect(result).toMatchObject({ reachable: true, modelCount: 1 });
  });

  it("flags auth-required on 401 but still reports reachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    const result = await probeProviderConnection({
      type: "openai_compat",
      baseUrl: "http://host/v1",
    });
    expect(result).toMatchObject({ reachable: true, status: 401, authRequired: true });
  });

  it("reports unreachable on a network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const result = await probeProviderConnection({
      type: "openai_compat",
      baseUrl: "http://host/v1",
    });
    expect(result.reachable).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("reports nothing-to-probe for a curated provider with no endpoint", async () => {
    const result = await probeProviderConnection({ type: "anthropic" });
    expect(result.reachable).toBe(false);
    expect(result.error).toMatch(/no operator endpoint/);
  });
});
