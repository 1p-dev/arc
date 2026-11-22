import { describe, expect, it } from "vitest";
import { copilotApiOrigin, isClassicGitHubToken, parseCopilotAccount } from "./github-copilot-api.js";

describe("copilotApiOrigin", () => {
  it("takes GitHub's Copilot hosts over https, and an enterprise's copilot-api host", () => {
    expect(copilotApiOrigin("https://api.individual.githubcopilot.com")).toBe(
      "https://api.individual.githubcopilot.com",
    );
    expect(copilotApiOrigin("https://API.Business.GitHubCopilot.com/")).toBe("https://api.business.githubcopilot.com");
    expect(copilotApiOrigin("https://copilot-api.acme.ghe.com")).toBe("https://copilot-api.acme.ghe.com");
  });

  it("refuses any other host, scheme, port, credentials, path, query or fragment", () => {
    for (const raw of [
      "https://evil.example",
      "https://githubcopilot.com.evil.example",
      "https://evilgithubcopilot.com",
      "http://api.individual.githubcopilot.com",
      "https://api.individual.githubcopilot.com:444",
      "https://a:b@api.individual.githubcopilot.com", // secret-scan-ok pii-ok: hostile fixture, no credential
      "https://api.individual.githubcopilot.com/v1",
      "https://api.individual.githubcopilot.com/?x=1",
      "https://api.individual.githubcopilot.com/#x",
      "https://copilot-api.acme.ghe.com.evil.example",
      "https://x.copilot-api.acme.ghe.com",
      "javascript:alert(1)",
      "",
      42,
      undefined,
    ]) {
      expect(copilotApiOrigin(raw), String(raw)).toBeUndefined();
    }
  });
});

describe("parseCopilotAccount", () => {
  it("reads the host, chat, and whether usage past the plan bills", () => {
    expect(
      parseCopilotAccount({
        endpoints: { api: "https://api.individual.githubcopilot.com" },
        chat_enabled: true,
        access_type_sku: "free_limited_copilot",
        quota_snapshots: { chat: { overage_permitted: false }, completions: { overage_permitted: false } },
      }),
    ).toEqual({
      apiBaseUrl: "https://api.individual.githubcopilot.com",
      chatEnabled: true,
      paidExtra: false,
      sku: "free_limited_copilot",
    });
    expect(
      parseCopilotAccount({
        endpoints: { api: "https://api.business.githubcopilot.com" },
        chat_enabled: true,
        quota_snapshots: { premium_interactions: { overage_permitted: true } },
      })?.paidExtra,
    ).toBe(true);
  });

  it("is no account when the reply names no host Arc would send the token to", () => {
    expect(parseCopilotAccount({ endpoints: { api: "https://evil.example" }, chat_enabled: true })).toBeUndefined();
    expect(parseCopilotAccount({ chat_enabled: true })).toBeUndefined();
    expect(parseCopilotAccount(null)).toBeUndefined();
    expect(parseCopilotAccount([])).toBeUndefined();
  });
});

describe("isClassicGitHubToken", () => {
  it("names a classic token, which Copilot does not take, and nothing else", () => {
    expect(isClassicGitHubToken("ghp_abc")).toBe(true); // secret-scan-ok: inert fixture
    expect(isClassicGitHubToken("github_pat_abc")).toBe(false); // secret-scan-ok: inert fixture
    expect(isClassicGitHubToken("gho_abc")).toBe(false); // secret-scan-ok: inert fixture
  });
});
