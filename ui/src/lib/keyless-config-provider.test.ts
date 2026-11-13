import { describe, expect, it } from "vitest";
import { configEntryRunsWithoutKey } from "./keyless-config-provider";

// A config entry holds no key (plan one-provider-connection, phase 7): the
// Providers page lists a config-only entry only when it runs with none, as the
// runtime's onboard.status counts it.
describe("configEntryRunsWithoutKey", () => {
  const local = { baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", models: [{ id: "local-model" }] };

  it("counts Ollama, Bedrock, the host's AWS chain and a local server with models of its own", () => {
    expect(configEntryRunsWithoutKey("ollama", { models: [] })).toBe(true);
    expect(configEntryRunsWithoutKey("amazon-bedrock", {})).toBe(true);
    expect(configEntryRunsWithoutKey("bedrock-eu", { auth: "aws-sdk" })).toBe(true);
    expect(configEntryRunsWithoutKey("local-llm", local)).toBe(true);
    expect(configEntryRunsWithoutKey("local-llm", { ...local, baseUrl: "http://[::1]:8080/v1" })).toBe(true);
  });

  it("does not count a remote endpoint, a local one with no models or API, or another auth mode", () => {
    expect(configEntryRunsWithoutKey("remote", { ...local, baseUrl: "https://llm.example.invalid/v1" })).toBe(false);
    expect(configEntryRunsWithoutKey("bare-local", { ...local, models: [] })).toBe(false);
    expect(configEntryRunsWithoutKey("no-api", { ...local, api: "" })).toBe(false);
    expect(configEntryRunsWithoutKey("token-local", { ...local, auth: "token" })).toBe(false);
    expect(configEntryRunsWithoutKey("google-vertex", { models: [] })).toBe(false);
    expect(configEntryRunsWithoutKey("broken", null)).toBe(false);
  });
});
