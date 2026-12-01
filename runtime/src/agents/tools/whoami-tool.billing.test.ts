/**
 * whoami says how the account the agent runs on bills, in the pages' words, as
 * the runtime answers it on the account's row (onboard.status `billing`; the
 * routing experience, lane 8a). The account store, the session's usage and the
 * routing store are replaced.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: ["profile:openai:default", "profile:1p-provider:default"],
    providers: [
      { id: "openai:default", provider: "openai", type: "api_key", source: "profile", billing: "pay_per_use" },
      {
        id: "1p-provider:default",
        provider: "1p-provider",
        type: "api_key",
        source: "profile",
        billing: "in_your_plan",
        ownerBilling: {
          configurable: true,
          default: { mode: "flat_rate", by: "operator", at: "2026-11-30T08:00:00.000Z" },
          models: {
            "claude-opus-4-6": { mode: "pay_per_use", by: "operator", at: "2026-11-30T08:01:00.000Z" },
            "local-free-model": { mode: "free", by: "operator", at: "2026-11-30T08:02:00.000Z" },
          },
        },
      },
    ],
    accountOrder: {},
  }),
}));

vi.mock("../auth-profiles/account-identity.js", () => ({ backfillAccountProfiles: async () => undefined }));

vi.mock("./model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));

vi.mock("./session-effort.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-effort.js")>()),
  getResolvedSessionEffort: async () => null,
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => null,
}));

const { createWhoamiTool } = await import("./whoami-tool.js");

describe("whoami: how the account bills", () => {
  it("says the runtime's phrase for the account behind the running model", async () => {
    const tool = createWhoamiTool({ sessionKey: "agent:main:main", modelProvider: "openai", modelId: "gpt-fixture" });
    const result = (await (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
      "call",
      {},
    )) as Record<string, unknown>;
    expect(result).toMatchObject({
      status: "ok",
      provider: "openai",
      accountId: "openai:default",
      billing: "Pay per use",
    });
  });

  it("reports connection-default In your plan and per-model Pay per use / Free overrides on routers", async () => {
    const sonnetTool = createWhoamiTool({
      sessionKey: "agent:main:main",
      modelProvider: "1p-provider",
      modelId: "claude-sonnet-4-6",
    });
    const sonnetResult = (await (
      sonnetTool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>
    )("call", {})) as Record<string, unknown>;
    expect(sonnetResult).toMatchObject({
      status: "ok",
      provider: "1p-provider",
      accountId: "1p-provider:default",
      billing: "In your plan",
    });

    const opusTool = createWhoamiTool({
      sessionKey: "agent:main:main",
      modelProvider: "1p-provider",
      modelId: "claude-opus-4-6",
    });
    const opusResult = (await (opusTool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
      "call",
      {},
    )) as Record<string, unknown>;
    expect(opusResult).toMatchObject({
      status: "ok",
      provider: "1p-provider",
      accountId: "1p-provider:default",
      billing: "Pay per use",
    });

    const freeTool = createWhoamiTool({
      sessionKey: "agent:main:main",
      modelProvider: "1p-provider",
      modelId: "local-free-model",
    });
    const freeResult = (await (freeTool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
      "call",
      {},
    )) as Record<string, unknown>;
    expect(freeResult).toMatchObject({
      status: "ok",
      provider: "1p-provider",
      accountId: "1p-provider:default",
      billing: "Free",
    });
  });
});
