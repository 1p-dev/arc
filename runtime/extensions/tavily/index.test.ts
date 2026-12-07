import { beforeEach, describe, expect, it, vi } from "vitest";

const { providerAccessStatus } = vi.hoisted(() => ({ providerAccessStatus: vi.fn() }));

vi.mock("player-one/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/provider-auth")>()),
  providerAccessStatus,
}));

type ToolFactory = (ctx: { config?: unknown }) => Array<{ name: string }> | null;

async function register() {
  const { default: plugin } = await import("./index.js");
  const registrations = {
    webSearchProviders: [] as Array<Record<string, unknown>>,
    tools: [] as Array<{ factory: ToolFactory; names?: string[] }>,
  };
  plugin.register({
    registerWebSearchProvider(provider: Record<string, unknown>) {
      registrations.webSearchProviders.push(provider);
    },
    registerTool(factory: ToolFactory, opts?: { names?: string[] }) {
      registrations.tools.push({ factory, names: opts?.names });
    },
    config: {},
  } as never);
  return { plugin, registrations };
}

describe("tavily plugin", () => {
  beforeEach(() => {
    vi.resetModules();
    providerAccessStatus.mockReset();
  });

  it("registers the web search provider on the Tavily connection, and its two tools as one factory", async () => {
    const { plugin, registrations } = await register();

    expect(plugin.id).toBe("tavily");
    expect(plugin.name).toBe("Tavily Plugin");
    expect(registrations.webSearchProviders).toHaveLength(1);
    expect(registrations.webSearchProviders[0]).toMatchObject({
      id: "tavily",
      autoDetectOrder: 70,
      connection: "tavily",
    });
    expect(registrations.tools).toHaveLength(1);
    expect(registrations.tools[0]?.names).toEqual(["tavily_search", "tavily_extract"]);
  });

  it("shows an agent the tools only while the Tavily connection can serve", async () => {
    const { registrations } = await register();
    const factory = registrations.tools[0]?.factory;
    const config = { tools: {} };

    providerAccessStatus.mockReturnValue({ ok: false, provider: "tavily", reason: "not-connected" });
    expect(factory?.({ config })).toBeNull();
    expect(providerAccessStatus).toHaveBeenCalledWith({ provider: "tavily", cfg: config });

    providerAccessStatus.mockReturnValue({ ok: true, provider: "tavily", profileId: "tavily:default" });
    expect(factory?.({ config })?.map((tool) => tool.name)).toEqual(["tavily_search", "tavily_extract"]);
  });

  it("keeps the tools listed while its accounts are only refused for this turn, so a call names the account (T-1207)", async () => {
    const { registrations } = await register();
    const factory = registrations.tools[0]?.factory;
    for (const reason of ["not-for-others", "not-for-unattended"] as const) {
      providerAccessStatus.mockReturnValue({ ok: false, provider: "tavily", reason, profileId: "tavily:work" });
      expect(factory?.({ config: {} })?.map((tool) => tool.name)).toEqual(["tavily_search", "tavily_extract"]);
    }
    providerAccessStatus.mockReturnValue({ ok: false, provider: "tavily", reason: "switched-off" });
    expect(factory?.({ config: {} })).toBeNull();
  });
});
