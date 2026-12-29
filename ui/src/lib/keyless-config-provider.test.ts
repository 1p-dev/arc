import { describe, expect, it } from "vitest";
import { configEntryRunsWithoutKey, endpointLocationFromConfigEntry } from "./keyless-config-provider";

// A config entry holds no key (plan one-provider-connection, phase 7): the
// Accounts page lists a config-only entry only when it runs with none, as the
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

describe("endpointLocationFromConfigEntry", () => {
  it('returns "this machine" for loopback addresses and the host name alone elsewhere', () => {
    expect(endpointLocationFromConfigEntry("ollama", { baseUrl: "http://127.0.0.1:11434" })).toBe("this machine");
    expect(endpointLocationFromConfigEntry("local-llm", { baseUrl: "http://[::1]:8080/v1" })).toBe("this machine");
    expect(
      endpointLocationFromConfigEntry("team-llm", {
        baseUrl: "https://ops:hunter2@llm.example.com:8443/secret/v1?token=abc#frag", // secret-scan-ok: inert fixture
      }),
    ).toBe("llm.example.com");
  });

  it("returns undefined for named ports, missing addresses, non-http(s) URLs, or host Google credentials", () => {
    expect(endpointLocationFromConfigEntry("team-llm", { baseUrl: "https://llm.example.com:secret/v1" })).toBeUndefined();
    expect(endpointLocationFromConfigEntry("team-llm", { baseUrl: "file:///etc/passwd" })).toBeUndefined();
    expect(endpointLocationFromConfigEntry("team-llm", { models: [] })).toBeUndefined();
    expect(
      endpointLocationFromConfigEntry("google-vertex", {
        baseUrl: "https://us-central1-aiplatform.googleapis.com/v1",
      }),
    ).toBeUndefined();
    expect(
      endpointLocationFromConfigEntry("anthropic-vertex", {
        baseUrl: "https://us-east5-aiplatform.googleapis.com/v1",
      }),
    ).toBeUndefined();
  });
});
