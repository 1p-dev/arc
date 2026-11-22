import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopilotTokenRefusedError, resolveCopilotApiBase } from "./github-copilot-host.js";
import { forgetCopilotHosts, lastCopilotHost } from "./github-copilot-request.js";

const TOKEN = "github_pat_fixture"; // secret-scan-ok: inert fixture

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function account(api: string, overage: unknown = false) {
  return { endpoints: { api }, chat_enabled: true, quota_snapshots: { chat: { overage_permitted: overage } } };
}

describe("resolveCopilotApiBase", () => {
  afterEach(() => forgetCopilotHosts());

  it("sends the GitHub token itself to the host GitHub names for the account, with no exchange, and remembers it", async () => {
    const fetchFn = vi.fn(async () => reply(200, account("https://api.business.githubcopilot.com")));
    const resolved = await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn });
    expect(resolved).toEqual({ token: TOKEN, baseUrl: "https://api.business.githubcopilot.com" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/copilot_internal/user");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    // A redirect is never followed, so the token goes to api.github.com alone.
    expect(init.redirect).toBe("error");
    expect(lastCopilotHost(TOKEN)).toBe("https://api.business.githubcopilot.com");
  });

  it("remembers the host for a while, then asks again", async () => {
    let now = 1_000_000;
    const fetchFn = vi.fn(async () => reply(200, account("https://api.individual.githubcopilot.com")));
    await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn, now: () => now });
    now += 60_000;
    await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn, now: () => now });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    now += 31 * 60_000;
    await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn, now: () => now });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("refreshes the account's stored paid-extra answer from each read, failing closed when GitHub says nothing", async () => {
    const recorded: Array<{ profileId: string; paidExtra: boolean }> = [];
    const recordFacts = async (params: { profileId: string; facts: Record<string, string | undefined> }) => {
      recorded.push({ profileId: params.profileId, paidExtra: params.facts.paidExtra === "on" });
    };
    let now = 0;
    for (const [overage, body] of [
      [false, account("https://api.individual.githubcopilot.com", false)],
      [true, account("https://api.individual.githubcopilot.com", true)],
      [true, { endpoints: { api: "https://api.individual.githubcopilot.com" }, chat_enabled: true }],
      [true, { endpoints: { api: "https://api.individual.githubcopilot.com" }, quota_snapshots: "nonsense" }],
    ] as const) {
      now += 40 * 60_000;
      const fetchFn = vi.fn(async () => reply(200, body));
      await resolveCopilotApiBase(
        { githubToken: TOKEN, profileId: "github-copilot:default" },
        { fetchFn, now: () => now, recordFacts },
      );
      expect(recorded.at(-1)).toEqual({ profileId: "github-copilot:default", paidExtra: overage });
    }
  });

  // Frank's live bug, 22 Nov 2026: the models an account's plan is served are read again with its other facts, so a
  // plan changed since the connect is seen.
  it("refreshes the models the account's plan is served with each read, and reads none for a token with no account", async () => {
    const freeList = JSON.parse(
      fs.readFileSync(
        path.join(
          path.dirname(fileURLToPath(import.meta.url)),
          "../../../test/fixtures/github-copilot/models-copilot-free-2026-11-22.json",
        ),
        "utf8",
      ),
    ) as unknown;
    const routes = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url.endsWith("/models")
        ? reply(200, freeList)
        : reply(200, {
            ...account("https://api.individual.githubcopilot.com"),
            access_type_sku: "free_limited_copilot",
          });
    });
    const recorded: Array<Record<string, string | undefined>> = [];
    await resolveCopilotApiBase(
      { githubToken: TOKEN, profileId: "github-copilot:default" },
      { fetchFn: routes, now: () => 0, recordFacts: async ({ facts }) => void recorded.push(facts) },
    );
    expect(recorded).toEqual([{ paidExtra: "off", copilotModels: "gpt-4.1,gpt-4.1-2025-04-14" }]);
    forgetCopilotHosts();
    routes.mockClear();
    await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn: routes, now: () => 0 });
    expect(routes.mock.calls.map(([input]) => (typeof input === "string" ? input : (input as URL).href))).toEqual([
      "https://api.github.com/copilot_internal/user",
    ]);
  });

  it("clears the stored answer when the list carries no billing to apply Free's rule to, so every row is offered", async () => {
    const bare = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url.endsWith("/models")
        ? reply(200, { data: [{ id: "gpt-4.1", policy: { state: "enabled" } }] })
        : reply(200, {
            ...account("https://api.individual.githubcopilot.com"),
            access_type_sku: "free_limited_copilot",
          });
    });
    const recorded: Array<Record<string, string | undefined>> = [];
    await resolveCopilotApiBase(
      { githubToken: TOKEN, profileId: "github-copilot:default" },
      { fetchFn: bare, now: () => 0, recordFacts: async ({ facts }) => void recorded.push(facts) },
    );
    expect(recorded).toEqual([{ paidExtra: "off", copilotModels: undefined }]);
    expect(Object.hasOwn(recorded[0], "copilotModels")).toBe(true);
  });

  it("fails the dispatch with a sentence that names Accounts, never the token, when GitHub refuses it", async () => {
    const fetchFn = vi.fn(async () => reply(401, { message: "Bad credentials" }));
    const error = await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CopilotTokenRefusedError);
    expect(String((error as Error).message)).toContain("Accounts");
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });

  it("refuses a token with a line break or a NUL without sending it, and never quotes it", async () => {
    for (const bad of [`${TOKEN}\nX-Injected: 1`, `${TOKEN}\u0000`, `${TOKEN} trailing`]) {
      const fetchFn = vi.fn(async () => reply(200, account("https://api.individual.githubcopilot.com")));
      const error = await resolveCopilotApiBase({ githubToken: bad }, { fetchFn }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CopilotTokenRefusedError);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(String((error as Error).message)).not.toContain(TOKEN);
    }
  });

  it("keeps the last host known for the token when GitHub cannot be asked", async () => {
    let now = 0;
    const ok = vi.fn(async () => reply(200, account("https://api.business.githubcopilot.com")));
    await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn: ok, now: () => now });
    now += 40 * 60_000;
    const down = vi.fn(async () => reply(503, {}));
    expect((await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn: down, now: () => now })).baseUrl).toBe(
      "https://api.business.githubcopilot.com",
    );
  });

  it("answers an error's class, never its message, when the request itself fails", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value`);
    });
    const resolved = await resolveCopilotApiBase({ githubToken: TOKEN }, { fetchFn });
    expect(resolved.baseUrl).toBe("https://api.individual.githubcopilot.com");
  });
});
