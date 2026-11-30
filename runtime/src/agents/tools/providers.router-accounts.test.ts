/**
 * Router plan B-6 part 2: a trusted agent's providers action=list carries the accounts behind each router (the owner's
 * own account emails), so it can say which Claude account behind the router is cooling; a sandboxed session gets
 * none. The loopback gateway, the usage coordinator and the accounts reader are replaced.
 */
import { describe, expect, it, vi } from "vitest";
import type { RouterAccountsView } from "../../gateway/router-panel/accounts.js";

const VIEW: RouterAccountsView = {
  usageDays: 30,
  upstreams: [
    {
      id: "claude-code",
      company: "anthropic",
      kind: "subscription",
      label: "Claude Code",
      source: "management",
      modelCount: 20,
      accounts: [
        { ref: "5820a1b2c3d4e5f6", label: "two@example.test", status: "cooling", retryAt: 1 }, // pii-ok: fake address
      ],
    },
  ],
};

const mocks = vi.hoisted(() => ({ readRouterAccounts: vi.fn() }));

vi.mock("../../gateway/router-panel/accounts.js", () => ({ readRouterAccounts: mocks.readRouterAccounts }));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  loadProviderUsageSummary: () => new Promise(() => {}),
  peekProviderUsageSummary: () => ({ warmProviders: [], providers: [] }),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string) => {
        if (method === "providers.list") {
          return {
            providers: [
              { id: "cliproxy", type: "cliproxy", enabled: true },
              { id: "cliproxy-2", type: "cliproxy", enabled: true },
              { id: "openai", type: "openai", enabled: true },
            ],
          };
        }
        if (method === "onboard.status") {
          return { providers: [], accountOrder: {} };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

async function list(ctx: { sandboxed?: boolean }): Promise<Record<string, unknown>> {
  mocks.readRouterAccounts.mockReset();
  mocks.readRouterAccounts.mockReturnValue(VIEW);
  const result = (await createProvidersTool({ agentId: "main", ...ctx }).execute("call", {
    action: "list",
  })) as Record<string, unknown>;
  expect(result.status).toBe("ok");
  return result;
}

describe("providers list: the accounts behind each router", () => {
  it("gives a trusted agent each router's accounts, a named instance included", async () => {
    const result = await list({ sandboxed: false });
    expect(result.routerAccounts).toEqual({ cliproxy: VIEW, "cliproxy-2": VIEW });
    expect(String(result.routerAccountsNote)).toContain("never in Arc");
    expect(mocks.readRouterAccounts.mock.calls.map(([provider]) => provider)).toEqual(["cliproxy", "cliproxy-2"]);
  });

  it("gives a sandboxed session none, reading nothing", async () => {
    const result = await list({ sandboxed: true });
    expect(result).not.toHaveProperty("routerAccounts");
    expect(JSON.stringify(result)).not.toContain("two@example.test"); // pii-ok: fake address
    expect(mocks.readRouterAccounts).not.toHaveBeenCalled();
  });
});
