/**
 * "What is my OpenAI key used for?" (the routing experience, lane 8a): the
 * providers tool answers from the runtime's own Used for rows, the ones the
 * Accounts page draws, in the page's words, and derives none of them. The
 * loopback gateway is replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

const OPENAI_ROWS = [
  {
    kind: "chat",
    place: "not_routable",
    routable: false,
    phrase: "pay_per_use",
    canBill: true,
    reason: "placed_not_routable",
  },
  { kind: "image-generation", place: "routable", routable: true, phrase: "pay_per_use", canBill: true },
  { kind: "transcription", place: "routable", routable: true, phrase: "pay_per_use", canBill: true },
];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "onboard.status") {
          return {
            providers: [
              { id: "openai:default", provider: "openai", type: "api_key", source: "profile", billing: "pay_per_use" },
              {
                id: "openai-codex:frank",
                provider: "openai-codex",
                type: "oauth",
                source: "profile",
                billing: "in_your_plan",
              },
              { id: "env:OPENROUTER_API_KEY", provider: "openrouter", source: "env" },
            ],
            accountOrder: {},
          };
        }
        if (method === "providers.usedFor") {
          if (params.profileId === "openai:default") {
            return { ok: true, profileId: params.profileId, stepOpen: false, rows: OPENAI_ROWS };
          }
          if (params.profileId === "openai-codex:frank") {
            return {
              ok: true,
              profileId: params.profileId,
              stepOpen: false,
              rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
            };
          }
          if (params.profileId === "google:default") {
            return {
              ok: true,
              profileId: params.profileId,
              stepOpen: false,
              rows: [
                {
                  kind: "embedding",
                  place: "routable",
                  routable: true,
                  phrase: "pay_per_use",
                  canBill: true,
                  modelsOff: true,
                },
              ],
            };
          }
          if (params.profileId === "broken:default") {
            throw new Error("the auth store could not be read");
          }
          throw new Error(`unknown provider account: ${String(params.profileId)}`);
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createProvidersTool().execute("call", params)) as Record<string, unknown>;
}

describe("providers tool: what an account is used for", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("answers used_for for a provider with the runtime's rows for each of its stored accounts, in the page's words", async () => {
    const result = await run({ action: "used_for", provider: "openai" });
    expect(result.status).toBe("ok");
    const [account] = result.accounts as Array<{ profileId: string; rows: Array<Record<string, unknown>> }>;
    expect((result.accounts as unknown[]).length).toBe(1);
    expect(account?.profileId).toBe("openai:default");
    expect(account?.rows).toEqual(
      OPENAI_ROWS.map((row, index) => ({
        ...row,
        label: ["Chat", "Making images", "Transcription"][index],
        billing: "Pay per use",
      })),
    );
    expect(requests.filter((request) => request.method === "providers.usedFor")).toEqual([
      { method: "providers.usedFor", params: { profileId: "openai:default" } },
    ]);
  });

  it("explains a use that is on while its models are switched off, and only then", async () => {
    const off = await run({ action: "used_for", profileId: "google:default" });
    expect(off.accounts).toMatchObject([{ rows: [{ kind: "embedding", routable: true, modelsOff: true }] }]);
    expect(String(off.modelsOffNote)).toContain("the account is not used for it by itself");
    expect(String(off.modelsOffNote)).toContain(
      "except by a Search chats by meaning index already built on one of them",
    );
    expect(await run({ action: "used_for", profileId: "openai-codex:frank" })).not.toHaveProperty("modelsOffNote");
  });

  it("answers used_for for one account, and says when there is no such account", async () => {
    const one = await run({ action: "used_for", profileId: "openai-codex:frank" });
    expect(one).toMatchObject({
      status: "ok",
      accounts: [
        { profileId: "openai-codex:frank", rows: [{ label: "Chat", billing: "In your plan", routable: true }] },
      ],
    });
    expect(await run({ action: "used_for", profileId: "nobody:here" })).toMatchObject({
      status: "error",
      error: "not_found",
    });
    expect(await run({ action: "used_for" })).toMatchObject({ status: "error", error: "invalid_params" });
    // A runtime that cannot answer is said as such, never as an account that does not exist.
    const broken = await run({ action: "used_for", profileId: "broken:default" });
    expect(broken).toMatchObject({ status: "error", error: "providers_failed" });
    expect(String(broken.message)).toContain("the auth store could not be read");
  });

  it("lists each stored account with its Used for rows and how it bills, and leaves an env key's row as it came", async () => {
    const result = await run({ action: "list" });
    const accounts = result.accounts as Array<Record<string, unknown>>;
    expect(accounts[0]).toMatchObject({ id: "openai:default", billing: "Pay per use" });
    expect(accounts[0]?.usedFor).toHaveLength(3);
    expect(accounts[1]).toMatchObject({
      id: "openai-codex:frank",
      billing: "In your plan",
      usedFor: [{ label: "Chat", routable: true }],
    });
    expect(accounts[2]).not.toHaveProperty("usedFor");
    expect(requests.filter((request) => request.method === "providers.usedFor").map((r) => r.params.profileId)).toEqual(
      ["openai:default", "openai-codex:frank"],
    );
  });
});
