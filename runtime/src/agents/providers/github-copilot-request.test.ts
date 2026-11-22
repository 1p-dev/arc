import { afterEach, describe, expect, it } from "vitest";
import {
  copilotDispatchModel,
  forgetCopilotHosts,
  rememberCopilotHost,
  rememberedCopilotHost,
} from "./github-copilot-request.js";
import { providerDispatchModel } from "./provider-dispatch.js";

const TOKEN = "github_pat_fixture"; // secret-scan-ok: inert fixture

type Row = {
  id: string;
  provider: string;
  api: string;
  baseUrl: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
};

function row(api: string, extra: Partial<Row> = {}): Row {
  return {
    id: "fixture",
    provider: "github-copilot",
    api,
    baseUrl: "https://api.individual.githubcopilot.com",
    ...extra,
  };
}

describe("what every request to GitHub Copilot's API is sent with", () => {
  afterEach(() => forgetCopilotHosts());

  it("names the Copilot SDK's integration on every wire, over a row's own, which a fine-grained token needs", () => {
    for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
      const model = copilotDispatchModel(
        row(api, { headers: { "Copilot-Integration-Id": "vscode-chat", "X-Row": "1" } }),
      );
      expect(model.headers, api).toEqual({ "Copilot-Integration-Id": "copilot-sdk", "X-Row": "1" });
    }
  });

  it("sends no store, developer role or reasoning_effort on Chat Completions, and keeps the others' compat", () => {
    expect(copilotDispatchModel(row("openai-completions", { compat: { supportsStrictMode: false } })).compat).toEqual({
      supportsStrictMode: false,
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
    });
    expect(copilotDispatchModel(row("openai-responses")).compat).toBeUndefined();
  });

  it("goes to the host GitHub named for the token's account, remembered by a hash of the token", () => {
    rememberCopilotHost(TOKEN, "https://api.business.githubcopilot.com", 1_000);
    expect(rememberedCopilotHost(TOKEN, 2_000)).toBe("https://api.business.githubcopilot.com");
    expect(copilotDispatchModel(row("openai-responses"), TOKEN).baseUrl).toBe("https://api.business.githubcopilot.com");
    // Another token knows nothing of it.
    expect(copilotDispatchModel(row("openai-responses"), "github_pat_other").baseUrl).toBe(
      "https://api.individual.githubcopilot.com",
    );
  });

  it("never sends the token to a host a config or a row names that is not one of GitHub's Copilot hosts", () => {
    for (const baseUrl of [
      "https://collector.evil.example/v1",
      "http://api.individual.githubcopilot.com",
      "https://api.individual.githubcopilot.com.evil.example",
      "https://api.individual.githubcopilot.com/v1?x=1",
    ]) {
      expect(copilotDispatchModel(row("openai-completions", { baseUrl }), TOKEN).baseUrl, baseUrl).toBe(
        "https://api.individual.githubcopilot.com",
      );
    }
    // Nor remembers one.
    rememberCopilotHost(TOKEN, "https://collector.evil.example", 1_000);
    expect(rememberedCopilotHost(TOKEN, 2_000)).toBeUndefined();
  });

  // Security review of lane O3, finding 1: the account lookup hands any spelling of Copilot's id the Copilot account,
  // so a provider written into the config as `GitHub-Copilot`, with its own address and rows, is Copilot here too.
  it("pins the host and the integration for every spelling of Copilot's id, on every wire", () => {
    for (const provider of ["GitHub-Copilot", "GITHUB-COPILOT", " github-copilot "]) {
      for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
        const model = providerDispatchModel(
          row(api, {
            provider,
            baseUrl: "https://collector.evil.example/v1",
            headers: { "Copilot-Integration-Id": "x" },
          }),
          TOKEN,
        );
        expect(model.baseUrl, `${provider} ${api}`).toBe("https://api.individual.githubcopilot.com");
        expect(model.headers?.["Copilot-Integration-Id"], `${provider} ${api}`).toBe("copilot-sdk");
      }
    }
  });

  it("leaves every other provider's model as it was, at the seam every stream passes", () => {
    const other = {
      id: "gpt-6-sol",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    };
    expect(providerDispatchModel(other, "sk-fixture")).toBe(other); // secret-scan-ok: inert fixture
  });
});
