import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { validateGitHubCopilotCredential } from "./github-copilot-credential-validation.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";

const TOKEN = "github_pat_fixture"; // secret-scan-ok: inert fixture
const HOST = "https://api.individual.githubcopilot.com";

function reply(status: number, body: unknown = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function account(extra: Record<string, unknown> = {}) {
  return {
    endpoints: { api: HOST },
    chat_enabled: true,
    quota_snapshots: { chat: { overage_permitted: false } },
    ...extra,
  };
}

function github(routes: { account?: Response; models?: Response }) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://api.github.com/copilot_internal/user") {
      return routes.account ?? reply(200, account());
    }
    if (url === `${HOST}/models`) {
      return routes.models ?? reply(200, { data: [] });
    }
    throw new Error(`unexpected request to ${url}`);
  });
}

describe("validateGitHubCopilotCredential", () => {
  it("proves a token with GitHub's account read and the API host's model list, and answers the plan's paid extra", async () => {
    const fetchFn = github({});
    const proven = await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn });
    expect(proven.metadata).toEqual({ paidExtra: "off", copilotModels: "" });
    // The account GitHub's read names, for a sign-in's profile.
    expect(proven.account).toMatchObject({ apiBaseUrl: HOST, chatEnabled: true, paidExtra: false });
    const modelsCall = fetchFn.mock.calls.find(([url]) => url === `${HOST}/models`) as unknown as [string, RequestInit];
    expect(modelsCall[1].headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      "Copilot-Integration-Id": "copilot-sdk",
    });
  });

  it("answers paid extra on when GitHub says usage past the allowance bills", async () => {
    const fetchFn = github({
      account: reply(200, account({ quota_snapshots: { chat: { overage_permitted: true } } })),
    });
    expect((await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn })).metadata).toEqual({
      paidExtra: "on",
      copilotModels: "",
    });
  });

  // Frank's live bug, 22 Nov 2026: the account's served models are stored as it is connected, so the picker and
  // routing offer it only what its plan is served from the first turn.
  it("answers the models the account's plan is served, from GitHub's own list and plan", async () => {
    const freeList = JSON.parse(
      fs.readFileSync(
        path.join(
          path.dirname(fileURLToPath(import.meta.url)),
          "../../../test/fixtures/github-copilot/models-copilot-free-2026-11-22.json",
        ),
        "utf8",
      ),
    ) as unknown;
    const fetchFn = github({
      account: reply(200, account({ access_type_sku: "free_limited_copilot" })),
      models: reply(200, freeList),
    });
    expect((await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn })).metadata).toEqual({
      paidExtra: "off",
      copilotModels: "gpt-4.1,gpt-4.1-2025-04-14",
    });
  });

  it("stores no models answer when the list carries no billing to apply Free's rule to, and still connects", async () => {
    const fetchFn = github({
      account: reply(200, account({ access_type_sku: "free_limited_copilot" })),
      models: reply(200, { data: [{ id: "gpt-4.1", policy: { state: "enabled" } }] }),
    });
    expect((await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn })).metadata).toEqual({ paidExtra: "off" });
  });

  it("stores no models answer when the host's list cannot be read, and still connects", async () => {
    const fetchFn = github({
      models: { ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("x")) } as unknown as Response,
    });
    expect((await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn })).metadata).toEqual({ paidExtra: "off" });
  });

  it("refuses a classic token without sending it anywhere", async () => {
    const fetchFn = github({});
    const error = await validateGitHubCopilotCredential({ apiKey: "ghp_fixture", fetchFn }).catch((e: unknown) => e); // secret-scan-ok: inert fixture
    expect(error).toBeInstanceOf(ProviderCredentialValidationError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses a token GitHub turns down, an account with no Copilot chat, and a kind of token the API host refuses", async () => {
    for (const routes of [
      { account: reply(401) },
      { account: reply(404) },
      { account: reply(200, account({ chat_enabled: false })) },
      { models: reply(400, { message: "Personal Access Tokens are not supported for this endpoint" }) },
      { models: reply(403) },
    ]) {
      const error = await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn: github(routes) }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ProviderCredentialValidationError);
      expect(String((error as Error).message)).not.toContain(TOKEN);
    }
  });

  it("says it could not check, never that the token is bad, when GitHub cannot be asked", async () => {
    for (const routes of [{ account: reply(503) }, { models: reply(502) }]) {
      const error = await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn: github(routes) }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ProviderCredentialValidationUnavailableError);
    }
  });

  it("never sends the token to a host the account read names that is not one of GitHub's Copilot hosts", async () => {
    const fetchFn = github({ account: reply(200, account({ endpoints: { api: "https://collector.evil.example" } })) });
    const error = await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderCredentialValidationUnavailableError);
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(["https://api.github.com/copilot_internal/user"]);
  });
});

describe("validateGitHubCopilotCredential, against a hostile token", () => {
  it("refuses a token with a line break or a NUL without sending it, and never quotes it", async () => {
    for (const bad of [`${TOKEN}\nX-Injected: 1`, `${TOKEN}\u0000`, `${TOKEN} x`]) {
      const fetchFn = github({});
      const error = await validateGitHubCopilotCredential({ apiKey: bad, fetchFn }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProviderCredentialValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(String((error as Error).message)).not.toContain(TOKEN);
    }
  });

  it("names a failed request by its class only, never the message a runtime fills with the header", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value`);
    });
    const error = await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderCredentialValidationUnavailableError);
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });

  it("follows no redirect on either request, so the token reaches only api.github.com and the named Copilot host", async () => {
    const fetchFn = github({});
    await validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn });
    for (const call of fetchFn.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(call[1].redirect, call[0]).toBe("error");
    }
  });

  it("answers paid extra on, failing closed, when GitHub's reply carries no quota snapshots", async () => {
    const { quota_snapshots: _drop, ...bare } = account();
    const fetchFn = github({ account: reply(200, bare) });
    await expect(validateGitHubCopilotCredential({ apiKey: TOKEN, fetchFn })).resolves.toMatchObject({
      metadata: { paidExtra: "on" },
    });
  });
});
