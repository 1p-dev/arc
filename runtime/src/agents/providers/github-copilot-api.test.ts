import { describe, expect, it } from "vitest";
import {
  copilotApiOrigin,
  isClassicGitHubToken,
  isGitHubCopilotProvider,
  isHeaderSafeToken,
  parseCopilotAccount,
  readCopilotAccount,
} from "./github-copilot-api.js";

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

  it("reads paid extra failing closed: only every snapshot saying overage is not permitted reads as none", () => {
    const api = { endpoints: { api: "https://api.individual.githubcopilot.com" } };
    for (const quota_snapshots of [
      undefined,
      null,
      "nonsense",
      {},
      { chat: "x" },
      { chat: {} },
      { chat: { overage_permitted: "false" } },
    ]) {
      expect(parseCopilotAccount({ ...api, quota_snapshots })?.paidExtra, JSON.stringify(quota_snapshots)).toBe(true);
    }
    expect(
      parseCopilotAccount({
        ...api,
        quota_snapshots: { chat: { overage_permitted: false }, other: { overage_permitted: true } },
      })?.paidExtra,
    ).toBe(true);
    expect(
      parseCopilotAccount({
        ...api,
        quota_snapshots: { chat: { overage_permitted: false }, other: { overage_permitted: false } },
      })?.paidExtra,
    ).toBe(false);
  });

  it("is no account when the reply names no host Arc would send the token to", () => {
    expect(parseCopilotAccount({ endpoints: { api: "https://evil.example" }, chat_enabled: true })).toBeUndefined();
    expect(parseCopilotAccount({ chat_enabled: true })).toBeUndefined();
    expect(parseCopilotAccount(null)).toBeUndefined();
    expect(parseCopilotAccount([])).toBeUndefined();
  });

  // A sign-in's account is named for the GitHub login, so only a login in GitHub's own shape is taken.
  it("reads the GitHub login and numeric id, and leaves out any other shape", () => {
    const base = { endpoints: { api: "https://api.individual.githubcopilot.com" }, chat_enabled: true };
    expect(parseCopilotAccount({ ...base, login: "octo-cat", id: 583231 })).toMatchObject({
      login: "octo-cat",
      userId: "583231",
    });
    for (const login of ["<script>", "octo cat", "a".repeat(40), "", "../admin", 42]) {
      expect(parseCopilotAccount({ ...base, login })).not.toHaveProperty("login");
    }
    for (const id of ["583231", 1.5, Number.MAX_SAFE_INTEGER + 2, null]) {
      expect(parseCopilotAccount({ ...base, id })).not.toHaveProperty("userId");
    }
  });

  // Security review of lane O3, finding 5: the plan's name is stored on the account and shown, so it is bounded.
  it("reads the plan's name only in GitHub's shape and length", () => {
    const base = { endpoints: { api: "https://api.individual.githubcopilot.com" }, chat_enabled: true };
    expect(parseCopilotAccount({ ...base, access_type_sku: "free_limited_copilot" })?.sku).toBe("free_limited_copilot");
    for (const access_type_sku of ["<img src=x>", "free plan", "a".repeat(65), "", "free\nlimited", 7]) {
      expect(parseCopilotAccount({ ...base, access_type_sku })).not.toHaveProperty("sku");
    }
  });
});

describe("isClassicGitHubToken", () => {
  it("names a classic token, which Copilot does not take, and nothing else", () => {
    expect(isClassicGitHubToken("ghp_abc")).toBe(true); // secret-scan-ok: inert fixture
    expect(isClassicGitHubToken("github_pat_abc")).toBe(false); // secret-scan-ok: inert fixture
    expect(isClassicGitHubToken("gho_abc")).toBe(false); // secret-scan-ok: inert fixture
  });
});

describe("readCopilotAccount", () => {
  const TOKEN = "github_pat_fixture"; // secret-scan-ok: inert fixture

  it("takes only a token an HTTP header can carry, and sends nothing else", async () => {
    expect(isHeaderSafeToken(TOKEN)).toBe(true);
    for (const bad of [`${TOKEN}\n`, `${TOKEN}\r\nX: 1`, `${TOKEN}\u0000`, ` ${TOKEN}`, "", "x".repeat(2000)]) {
      expect(isHeaderSafeToken(bad), JSON.stringify(bad.slice(0, 30))).toBe(false);
      const fetchFn = async () => {
        throw new Error("must not be called");
      };
      const read = await readCopilotAccount({ token: bad, fetchFn: fetchFn as unknown as typeof fetch });
      expect(read).toMatchObject({ ok: false, refused: true });
    }
  });

  it("answers an error's class, never its message, which a runtime fills with the header's value", async () => {
    const fetchFn = async () => {
      throw new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value`);
    };
    const read = await readCopilotAccount({ token: TOKEN, fetchFn: fetchFn as unknown as typeof fetch });
    expect(read).toEqual({ ok: false, refused: false, message: "TypeError" });
  });

  it("follows no redirect from api.github.com", async () => {
    let seen: RequestInit | undefined;
    const fetchFn = async (_url: string, init?: RequestInit) => {
      seen = init;
      return { ok: false, status: 302, json: async () => ({}) } as Response;
    };
    const read = await readCopilotAccount({ token: TOKEN, fetchFn: fetchFn as unknown as typeof fetch });
    expect(seen?.redirect).toBe("error");
    expect(read).toMatchObject({ ok: false, refused: false });
  });

  // Review of lane O3, finding 4: Arc reads the account as itself, the Copilot SDK's integration, never as an editor.
  it("reads the account with the token as the bearer and Arc's own identity to Copilot", async () => {
    let seen: RequestInit | undefined;
    const fetchFn = async (_url: string, init?: RequestInit) => {
      seen = init;
      return { ok: false, status: 401, json: async () => ({}) } as Response;
    };
    await readCopilotAccount({ token: TOKEN, fetchFn: fetchFn as unknown as typeof fetch });
    expect(seen?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json",
      "Copilot-Integration-Id": "copilot-sdk",
    });
  });
});

describe("isGitHubCopilotProvider", () => {
  it("reads Copilot's id as the account lookup does, and nothing else", () => {
    for (const provider of ["github-copilot", "GitHub-Copilot", "GITHUB-COPILOT", " github-copilot\t"]) {
      expect(isGitHubCopilotProvider(provider), provider).toBe(true);
    }
    for (const provider of ["", undefined, "copilot", "github", "github-copilot-evil", "github_copilot", "openai"]) {
      expect(isGitHubCopilotProvider(provider), String(provider)).toBe(false);
    }
  });
});
