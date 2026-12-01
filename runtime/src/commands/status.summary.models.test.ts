/**
 * One status summary reads the router's default model once, however many
 * session rows it shows. Before, every recent row ran the router (an
 * accounts-store clone and a curated-row walk each): about a thousand runs per
 * summary on a 10k-session instance with no configured default, which held
 * the event loop for 4-6 s on every health refresh (instance.overview).
 *
 * The rows must still answer exactly as the uncached per-row resolution does,
 * including rows whose model differs from their agent's: an agent with its own
 * model, a bare model read against it, an override with and without its own
 * provider.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { PlayerOneConfig } from "../config/types.js";

const ROUTED = { provider: "anthropic", model: "claude-routed" };

const mocks = vi.hoisted(() => ({
  resolveConfiguredModelRef: vi.fn((): { provider: string; model: string } | undefined => ROUTED),
  // A bare id names one catalogue model when it starts with `bare-`, else none.
  parseModelRef: vi.fn((raw: string) => (raw.startsWith("bare-") ? { provider: "catalogue", model: raw } : null)),
  readSessionStoreOverviewReadOnly: vi.fn(),
  agents: [] as Array<{ id: string }>,
  stores: new Map<string, Record<string, SessionEntry | undefined>>(),
}));

vi.mock("../agents/model-selection.js", () => ({
  parseModelRef: mocks.parseModelRef,
  resolveConfiguredModelRef: mocks.resolveConfiguredModelRef,
}));

vi.mock("../config/sessions/store-read.js", () => ({
  readSessionStoreOverviewReadOnly: mocks.readSessionStoreOverviewReadOnly,
}));

vi.mock("../config/sessions/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/paths.js")>()),
  resolveStorePath: (_store: string | undefined, opts?: { agentId?: string }) => `/stores/${opts?.agentId}.json`,
}));

vi.mock("../gateway/agent-list.js", () => ({
  listGatewayAgentsBasic: () => ({ defaultId: mocks.agents[0]?.id ?? "main", agents: mocks.agents }),
}));

vi.mock("../channels/config-presence.js", () => ({
  hasPotentialConfiguredChannels: () => false,
}));

vi.mock("../infra/sentry-summary.js", () => ({
  resolveSentrySummaryForAgent: () => ({ enabled: false, every: "0", everyMs: 0 }),
}));

vi.mock("../infra/system-events.js", () => ({
  peekSystemEvents: () => [],
}));

const { getStatusSessionTotals, getStatusSummary } = await import("./status.summary.js");
const { statusSummaryRuntime } = await import("./status.summary.runtime.js");

/** Rows whose model differs per row, beside rows that take their agent's default. */
function rowsFor(agentId: string, n: number): Record<string, SessionEntry> {
  const rows: Record<string, SessionEntry> = {};
  const shapes: Array<Partial<SessionEntry>> = [
    {},
    { model: "gpt-5.2", modelProvider: "openai" },
    { model: "bare-runtime" },
    { model: "provider-less" },
    { model: "xai/grok-4" },
    { modelOverride: "claude-opus", providerOverride: "anthropic" },
    { modelOverride: "bare-override" },
    { modelOverride: "nameless" },
  ];
  for (let i = 0; i < n; i += 1) {
    rows[`agent:${agentId}:s${i}`] = {
      sessionId: `${agentId}-${i}`,
      updatedAt: 1_700_000_000_000 + i * 1000 + agentId.length,
      ...shapes[i % shapes.length],
    } as SessionEntry;
  }
  return rows;
}

function setUp(agentIds: string[], rowsPerAgent: number, total = rowsPerAgent) {
  mocks.agents = agentIds.map((id) => ({ id }));
  mocks.stores = new Map(agentIds.map((id) => [`/stores/${id}.json`, rowsFor(id, rowsPerAgent)]));
  mocks.readSessionStoreOverviewReadOnly.mockImplementation(
    (storePath: string, opts: { recentLimit?: number } = {}) => {
      const rows = mocks.stores.get(storePath) ?? {};
      const limit = opts.recentLimit ?? 10;
      const recent = Object.fromEntries(
        Object.entries(rows)
          .toSorted(([, a], [, b]) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0))
          .slice(0, limit),
      );
      return { count: total, lastUpdatedAt: null, recent };
    },
  );
}

const CFG: PlayerOneConfig = {
  agents: {
    list: [
      { id: "own", model: "openai/gpt-own" },
      { id: "ownbare", model: "bare-agent" },
      { id: "ownnone", model: "names-nothing" },
    ],
  },
} as PlayerOneConfig;

const AGENTS = ["main", "own", "ownbare", "ownnone", ...Array.from({ length: 76 }, (_, i) => `a${i}`)];

describe("status summary model resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveConfiguredModelRef.mockImplementation(() => ROUTED);
  });

  it("runs the router once per summary, not once per session row", async () => {
    setUp(AGENTS, 10, 130);

    const summary = await getStatusSummary({ config: CFG });

    // 80 agents x 10 recent rows, each shown twice (byAgent and recent).
    expect(summary.sessions.byAgent.flatMap((entry) => entry.recent)).toHaveLength(800);
    expect(mocks.resolveConfiguredModelRef).toHaveBeenCalledTimes(1);
    // Each distinct bare id is read through the catalogue once.
    const bareReads = mocks.parseModelRef.mock.calls.map(([raw]) => raw);
    expect(bareReads.toSorted()).toEqual([...new Set(bareReads)].toSorted());
  });

  it("gives every row the model the uncached per-row resolution gives", async () => {
    setUp(AGENTS, 10);

    const summary = await getStatusSummary({ config: CFG });
    const configModel = summary.sessions.defaults.model ?? undefined;
    const rows = summary.sessions.byAgent.flatMap((entry) =>
      entry.recent.map((row) => ({ agentId: entry.agentId, row })),
    );
    const distinctModels = new Set<string | null>();
    for (const { agentId, row } of rows) {
      const entry = mocks.stores.get(`/stores/${agentId}.json`)?.[row.key];
      const expected = statusSummaryRuntime.resolveSessionModelRef(CFG, entry, agentId);
      expect(row.model, `${agentId} ${row.key}`).toBe(expected.model ?? configModel ?? null);
      distinctModels.add(row.model);
    }
    // The fixture really does vary per row and per agent.
    expect(distinctModels).toEqual(
      new Set([
        "claude-routed",
        "gpt-5.2",
        "bare-runtime",
        "provider-less",
        "grok-4",
        "claude-opus",
        "bare-override",
        "nameless",
        "gpt-own",
        "bare-agent",
      ]),
    );
    // The whole-instance recent list agrees with the uncached answers too.
    for (const row of summary.sessions.recent) {
      const agentId = row.key.split(":")[1] ?? "";
      const entry = mocks.stores.get(`/stores/${agentId}.json`)?.[row.key];
      expect(row.model).toBe(statusSummaryRuntime.resolveSessionModelRef(CFG, entry, undefined).model ?? configModel);
    }
  });

  it("keeps one resolver per summary, so a new summary sees a new router answer", async () => {
    setUp(["main"], 3);
    const first = await getStatusSummary({ config: {} as PlayerOneConfig });
    mocks.resolveConfiguredModelRef.mockReturnValue({ provider: "openai", model: "gpt-next" });

    const second = await getStatusSummary({ config: {} as PlayerOneConfig });

    expect(first.sessions.defaults.model).toBe("claude-routed");
    expect(second.sessions.defaults.model).toBe("gpt-next");
    expect(mocks.resolveConfiguredModelRef).toHaveBeenCalledTimes(2);
  });
});

describe("getStatusSessionTotals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveConfiguredModelRef.mockImplementation(() => ROUTED);
  });

  it("matches the summary's count and default model, reading no session rows", async () => {
    setUp(AGENTS, 10, 130);
    const summary = await getStatusSummary({ config: CFG });
    vi.clearAllMocks();

    const totals = await getStatusSessionTotals({ config: CFG });

    expect(totals).toEqual({ count: summary.sessions.count, defaultModel: summary.sessions.defaults.model });
    expect(totals.count).toBe(80 * 130);
    expect(mocks.resolveConfiguredModelRef).toHaveBeenCalledTimes(1);
    expect(mocks.readSessionStoreOverviewReadOnly).toHaveBeenCalledTimes(80);
    for (const [, opts] of mocks.readSessionStoreOverviewReadOnly.mock.calls) {
      expect(opts).toEqual({ recentLimit: 0 });
    }
  });

  it("names a configured default without the router, as the summary does", async () => {
    setUp(["main"], 1);
    const cfg = { agents: { defaults: { model: "openai/gpt-configured" } } } as PlayerOneConfig;

    const totals = await getStatusSessionTotals({ config: cfg });

    expect(totals.defaultModel).toBe("gpt-configured");
    expect(mocks.resolveConfiguredModelRef).not.toHaveBeenCalled();
  });

  it("says null with no provider connected", async () => {
    setUp(["main"], 1);
    mocks.resolveConfiguredModelRef.mockReturnValueOnce(undefined);

    const totals = await getStatusSessionTotals({ config: {} as PlayerOneConfig });

    expect(totals.defaultModel).toBeNull();
  });
});
