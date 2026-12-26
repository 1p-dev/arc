import { beforeEach, describe, expect, it, vi } from "vitest";
import { setModelIgnored, setModelSwitch } from "../../agents/routing/store.js";
import { bundledCatalogue } from "../../catalog/catalogue-holder.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";
import { embeddingProbeHandlers } from "./embedding-probe.js";

const mocks = vi.hoisted(() => ({
  probeEmbeddingModel: vi.fn(),
}));

vi.mock("../../embeddings/probe.js", () => ({ probeEmbeddingModel: mocks.probeEmbeddingModel }));
vi.mock("../../config/config.js", () => ({ loadConfig: () => ({}) }));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/tmp/agent-dir" }));

type Result = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function invoke(params: Record<string, unknown>) {
  let result: Result | undefined;
  await embeddingProbeHandlers["embedding.probe"]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      result = { ok, payload, error } as Result;
    },
  } as never);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

beforeEach(() => {
  mocks.probeEmbeddingModel.mockReset();
});

describe("embedding.probe", () => {
  it("accepts the ids the catalogue uses, dots, dashes, colons and slashes included", async () => {
    mocks.probeEmbeddingModel.mockResolvedValue({ ok: true });
    for (const model of [
      "gemini-embedding-2",
      "text-embedding-3-small",
      "voyage-3.5-lite",
      "perplexity/pplx-embed-v1-4b",
    ]) {
      expect(await invoke({ provider: "openai", model })).toMatchObject({ ok: true });
    }
  });

  it("probes the named embedding model and answers its result", async () => {
    const probed = { ok: true, provider: "google", model: "gemini-embedding-2", dimensions: 3072, latencyMs: 212 };
    mocks.probeEmbeddingModel.mockResolvedValue(probed);
    const result = await invoke({ provider: " google ", model: " gemini-embedding-2 " });
    expect(result).toMatchObject({ ok: true, payload: { result: probed } });
    expect(mocks.probeEmbeddingModel).toHaveBeenCalledWith({
      provider: "google",
      model: "gemini-embedding-2",
      cfg: {},
      agentDir: "/tmp/agent-dir",
    });
  });

  it("answers a model's failure as a result, not as an error, so the page can show it", async () => {
    const failed = {
      ok: false,
      provider: "google",
      model: "gemini-embedding-2",
      kind: "not-connected",
      message: "Google is not connected.",
      latencyMs: 4,
    };
    mocks.probeEmbeddingModel.mockResolvedValue(failed);
    expect(await invoke({ provider: "gemini", model: "gemini-embedding-2" })).toMatchObject({
      ok: true,
      payload: { result: failed },
    });
  });

  it("refuses a request that names no provider or no model, before any call", async () => {
    expect(await invoke({ provider: "openai" })).toMatchObject({ ok: false });
    expect(await invoke({ model: "text-embedding-3-small" })).toMatchObject({ ok: false });
    expect(mocks.probeEmbeddingModel).not.toHaveBeenCalled();
  });

  it("refuses a provider memory search has no adapter for, and a model id that is not one", async () => {
    expect(await invoke({ provider: "anthropic", model: "claude" })).toMatchObject({
      ok: false,
      error: { message: "embedding.probe provider is not an embedding provider" },
    });
    expect(await invoke({ provider: "ollama", model: "nomic" })).toMatchObject({ ok: false });
    expect(await invoke({ provider: "openai", model: "two words" })).toMatchObject({ ok: false });
    // Gemini's client puts the model in the request path: nothing that steers it gets through.
    for (const model of ["../x", "a/../b", "a?key=b", "a#b", "a%2e%2e", "a\\b", "models/x:embedContent?y"]) {
      expect(await invoke({ provider: "google", model })).toMatchObject({ ok: false });
    }
    expect(await invoke({ provider: "openai", model: "x".repeat(201) })).toMatchObject({ ok: false });
    expect(mocks.probeEmbeddingModel).not.toHaveBeenCalled();
  });

  it("refuses a model turned off for Memory search under an id it is sent as, and tests one that is only ignored", async () => {
    const superseded = bundledCatalogue().providers.find((entry) => entry.id === "google")?.kinds?.embedding
      ?.superseded;
    const [older, current] = Object.entries(superseded ?? {})[0] ?? [];
    if (!older || !current) {
      throw new Error("the real catalogue supersedes no Gemini embedding model");
    }
    await placeKindRows({});
    setModelSwitch("embedding", `gemini/${current}`, "off");
    for (const model of [current, older]) {
      expect(await invoke({ provider: "google", model })).toMatchObject({ ok: false });
    }
    expect(mocks.probeEmbeddingModel).not.toHaveBeenCalled();

    setModelSwitch("embedding", `gemini/${current}`, null);
    setModelIgnored(`google/${current}`, true);
    mocks.probeEmbeddingModel.mockResolvedValue({ ok: true });
    expect(await invoke({ provider: "google", model: current })).toMatchObject({ ok: true });
    setModelIgnored(`google/${current}`, false);
  });

  it("redacts a secret out of an unexpected failure", async () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"; // secret-scan-ok: made up, redacted by the code under test
    mocks.probeEmbeddingModel.mockRejectedValue(new Error(`config failed: ${secret}`));
    const result = await invoke({ provider: "openai", model: "text-embedding-3-small" });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.error)).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
