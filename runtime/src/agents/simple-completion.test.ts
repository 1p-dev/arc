import { beforeEach, describe, expect, it, vi } from "vitest";

const completeSimple = vi.hoisted(() => vi.fn());
const getApiKeyForModel = vi.hoisted(() => vi.fn());
const requireApiKey = vi.hoisted(() => vi.fn());
const resolveDefaultModelForAgent = vi.hoisted(() => vi.fn());
const resolveModelForJob = vi.hoisted(() => vi.fn());
const resolveModelAsync = vi.hoisted(() => vi.fn());
const prepareModelForSimpleCompletion = vi.hoisted(() => vi.fn());

vi.mock("./pi-api-registry.js", () => ({ completeSimple }));
vi.mock("./model-auth.js", () => ({ getApiKeyForModel, requireApiKey, requireApiKeyUnlessAwsSdk: requireApiKey }));
vi.mock("./model-selection.js", () => ({ resolveDefaultModelForAgent, resolveModelForJob }));
vi.mock("./pi-embedded-runner/model.js", () => ({ resolveModelAsync }));
vi.mock("./simple-completion-transport.js", () => ({ prepareModelForSimpleCompletion }));

import { completeSimpleText } from "./simple-completion.js";

const OLLAMA_ROW = { provider: "cloud-ollama", id: "deepseek-v4.1-flash", api: "ollama" };

describe("completeSimpleText", () => {
  beforeEach(() => {
    for (const mock of [
      completeSimple,
      getApiKeyForModel,
      requireApiKey,
      resolveDefaultModelForAgent,
      resolveModelForJob,
      resolveModelAsync,
      prepareModelForSimpleCompletion,
    ]) {
      mock.mockReset();
    }
    resolveModelAsync.mockResolvedValue({ model: OLLAMA_ROW });
    prepareModelForSimpleCompletion.mockImplementation(({ model }) => model);
    getApiKeyForModel.mockResolvedValue({ apiKey: "key", mode: "api-key" });
    requireApiKey.mockReturnValue("key");
    completeSimple.mockResolvedValue({ content: [{ type: "text", text: "ranked" }] });
  });

  it("hands a pick's level to the transport, off included (on Ollama it is the request's think)", async () => {
    resolveModelForJob.mockReturnValue({
      ref: { provider: "cloud-ollama", model: "deepseek-v4.1-flash" },
      thinking: "off",
    });
    const text = await completeSimpleText({
      message: "rank these",
      cfg: {},
      need: "fast",
      maxTokens: 2000,
      timeoutMs: 1000,
      logLabel: "test",
    });

    expect(text).toBe("ranked");
    expect(prepareModelForSimpleCompletion).toHaveBeenCalledWith({ model: OLLAMA_ROW, cfg: {}, thinking: "off" });
    // Off still puts no level on the completion's options.
    expect(completeSimple.mock.calls[0]?.[2]).not.toHaveProperty("reasoning");
  });

  it("hands the caller's level to the transport too, and none when there is no level", async () => {
    await completeSimpleText({
      message: "rank these",
      cfg: {},
      modelRef: { provider: "cloud-ollama", model: "deepseek-v4.1-flash" },
      thinking: "max",
      maxTokens: 2000,
      timeoutMs: 1000,
      logLabel: "test",
    });
    expect(prepareModelForSimpleCompletion).toHaveBeenLastCalledWith({ model: OLLAMA_ROW, cfg: {}, thinking: "max" });
    expect(completeSimple.mock.calls[0]?.[2]).toMatchObject({ reasoning: "xhigh" });

    await completeSimpleText({
      message: "rank these",
      cfg: {},
      modelRef: { provider: "cloud-ollama", model: "deepseek-v4.1-flash" },
      maxTokens: 2000,
      timeoutMs: 1000,
      logLabel: "test",
    });
    expect(prepareModelForSimpleCompletion).toHaveBeenLastCalledWith({ model: OLLAMA_ROW, cfg: {} });
  });
});
