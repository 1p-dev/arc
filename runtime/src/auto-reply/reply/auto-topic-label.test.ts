import { beforeEach, describe, expect, it, vi } from "vitest";

const completeSimple = vi.hoisted(() => vi.fn());
const getApiKeyForModel = vi.hoisted(() => vi.fn());
const requireApiKey = vi.hoisted(() => vi.fn());
const resolveDefaultModelForAgent = vi.hoisted(() => vi.fn());
const resolveModelForJob = vi.hoisted(() => vi.fn());
const jobAccount = vi.hoisted(() => vi.fn());
const resolveModelAsync = vi.hoisted(() => vi.fn());
const prepareModelForSimpleCompletion = vi.hoisted(() => vi.fn());

vi.mock("../../agents/pi-api-registry.js", () => {
  return {
    completeSimple,
  };
});

vi.mock("../../agents/model-auth.js", () => ({
  getApiKeyForModel,
  requireApiKey,
  // A simple completion asks through the Bedrock-aware helper; every case here
  // resolves a key, so it answers as requireApiKey does.
  requireApiKeyUnlessAwsSdk: requireApiKey,
}));

vi.mock("../../agents/model-selection.js", () => ({
  jobAccount,
  resolveDefaultModelForAgent,
  resolveModelForJob,
}));

vi.mock("../../agents/pi-embedded-runner/model.js", () => ({
  resolveModelAsync,
}));

vi.mock("../../agents/simple-completion-transport.js", () => ({
  prepareModelForSimpleCompletion,
}));

import { generateTopicLabel, resolveAutoTopicLabelConfig } from "./auto-topic-label.js";

describe("resolveAutoTopicLabelConfig", () => {
  const DEFAULT_PROMPT_SUBSTRING = "Generate a very short topic label";

  it("returns enabled with default prompt when both configs are undefined", () => {
    const result = resolveAutoTopicLabelConfig(undefined, undefined);
    expect(result).not.toBeNull();
    expect(result!.enabled).toBe(true);
    expect(result!.prompt).toContain(DEFAULT_PROMPT_SUBSTRING);
  });

  it("returns enabled with default prompt when config is true (boolean shorthand)", () => {
    const result = resolveAutoTopicLabelConfig(true, undefined);
    expect(result).not.toBeNull();
    expect(result!.enabled).toBe(true);
    expect(result!.prompt).toContain(DEFAULT_PROMPT_SUBSTRING);
  });

  it("returns null when config is false", () => {
    const result = resolveAutoTopicLabelConfig(false, undefined);
    expect(result).toBeNull();
  });

  it("returns enabled with custom prompt (object form)", () => {
    const result = resolveAutoTopicLabelConfig({ enabled: true, prompt: "Custom prompt" }, undefined);
    expect(result).not.toBeNull();
    expect(result!.enabled).toBe(true);
    expect(result!.prompt).toBe("Custom prompt");
  });

  it("returns null when object form has enabled: false", () => {
    const result = resolveAutoTopicLabelConfig({ enabled: false }, undefined);
    expect(result).toBeNull();
  });

  it("returns default prompt when object form has no prompt", () => {
    const result = resolveAutoTopicLabelConfig({ enabled: true }, undefined);
    expect(result).not.toBeNull();
    expect(result!.prompt).toContain(DEFAULT_PROMPT_SUBSTRING);
  });

  it("returns default prompt when object form has empty prompt", () => {
    const result = resolveAutoTopicLabelConfig({ enabled: true, prompt: "  " }, undefined);
    expect(result).not.toBeNull();
    expect(result!.prompt).toContain(DEFAULT_PROMPT_SUBSTRING);
  });

  it("per-DM config takes priority over account config", () => {
    const result = resolveAutoTopicLabelConfig(false, true);
    expect(result).toBeNull();
  });

  it("falls back to account config when direct config is undefined", () => {
    const result = resolveAutoTopicLabelConfig(undefined, {
      enabled: true,
      prompt: "Account prompt",
    });
    expect(result).not.toBeNull();
    expect(result!.prompt).toBe("Account prompt");
  });

  it("per-DM disabled overrides account enabled", () => {
    const result = resolveAutoTopicLabelConfig(false, { enabled: true, prompt: "Account prompt" });
    expect(result).toBeNull();
  });

  it("per-DM custom prompt overrides account prompt", () => {
    const result = resolveAutoTopicLabelConfig({ prompt: "DM prompt" }, { prompt: "Account prompt" });
    expect(result).not.toBeNull();
    expect(result!.prompt).toBe("DM prompt");
  });

  it("object form without enabled field defaults to enabled", () => {
    const result = resolveAutoTopicLabelConfig({ prompt: "Test" }, undefined);
    expect(result).not.toBeNull();
    expect(result!.enabled).toBe(true);
    expect(result!.prompt).toBe("Test");
  });
});

describe("generateTopicLabel", () => {
  beforeEach(() => {
    completeSimple.mockReset();
    getApiKeyForModel.mockReset();
    requireApiKey.mockReset();
    resolveDefaultModelForAgent.mockReset();
    resolveModelAsync.mockReset();
    prepareModelForSimpleCompletion.mockReset();

    resolveDefaultModelForAgent.mockReturnValue({ provider: "openai", model: "gpt-test" });
    resolveModelForJob.mockReset().mockReturnValue({ ref: { provider: "openai", model: "gpt-test" } });
    jobAccount.mockReset().mockReturnValue({ account: { provider: "openai", model: "gpt-dm" }, attended: true });
    resolveModelAsync.mockResolvedValue({
      model: { provider: "openai" },
      authStorage: {},
      modelRegistry: {},
    });
    prepareModelForSimpleCompletion.mockImplementation(({ model }) => model);
    getApiKeyForModel.mockResolvedValue({ apiKey: "resolved-key", mode: "api-key" });
    requireApiKey.mockReturnValue("resolved-key");
    completeSimple.mockResolvedValue({
      content: [{ type: "text", text: "Topic label" }],
    });
  });

  it("uses routed agentDir for model and auth resolution", async () => {
    await generateTopicLabel({
      userMessage: "Need help with invoices",
      prompt: "prompt",
      cfg: {},
      agentId: "billing",
      agentDir: "/tmp/agents/billing/agent",
    });

    // A topic label is a title: it asks the router with the titles' scope, which a "Chat titles" rule
    // covers and which, with none, asks for the cheap model, on the DM's account, attended.
    expect(resolveModelForJob).toHaveBeenCalledWith({
      cfg: {},
      agentId: "billing",
      scope: "auto-title",
      account: { provider: "openai", model: "gpt-dm" },
      attended: true,
      // The pool as resolved for the chat, with why, so the model is chosen under it.
      resolvedPool: expect.objectContaining({ source: "default" }),
    });
    expect(resolveDefaultModelForAgent).not.toHaveBeenCalled();
    expect(resolveModelAsync).toHaveBeenCalledWith(
      "openai",
      "gpt-test",
      "/tmp/agents/billing/agent",
      {},
      { waitForProviderList: {} },
    );
    expect(getApiKeyForModel).toHaveBeenCalledWith({
      model: { provider: "openai" },
      cfg: {},
      agentDir: "/tmp/agents/billing/agent",
      // A background call on the chat's model chooses its account by itself.
      routableFor: "chat",
    });
    expect(prepareModelForSimpleCompletion).toHaveBeenCalledWith({
      model: { provider: "openai" },
      cfg: {},
    });
  });

  it("runs at the level its route entry carries, and at the provider's default without one", async () => {
    resolveModelForJob.mockReturnValue({ ref: { provider: "openai", model: "gpt-test" }, thinking: "low" });
    await generateTopicLabel({ userMessage: "Need help with invoices", prompt: "prompt", cfg: {} });
    expect(completeSimple.mock.calls[0]?.[2]).toMatchObject({ reasoning: "low" });

    resolveModelForJob.mockReturnValue({ ref: { provider: "openai", model: "gpt-test" }, thinking: "off" });
    await generateTopicLabel({ userMessage: "Need help with invoices", prompt: "prompt", cfg: {} });
    expect(completeSimple.mock.calls[1]?.[2]).not.toHaveProperty("reasoning");
  });
});
