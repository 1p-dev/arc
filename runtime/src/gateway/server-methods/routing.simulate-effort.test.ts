/**
 * `routing.test` proves effort, not only the chain: beside the route it
 * returns the effective thinking level of every entry, primary first, from
 * the same ladder every attempt runs with no chat-level input. An entry's
 * own level shows as such; an entry without one shows where its level would
 * come from instead. Fake-provider ids, stubbed into the catalogue the same
 * way routing.simulate.test.ts does (router-testing: never a curated id).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadModelCatalog = vi.fn();

vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

const { setProvidersDbPathForTests, upsertProvider } = await import("../../agents/providers/store.js");
const { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } =
  await import("../../agents/providers/virtual-account-adapter.js");
const { flushRouterCaches } = await import("../../agents/routing/router.js");
const { closeRoutingStore, setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { routingHandlers } = await import("./routing.js");

type RespondCall = [boolean, unknown?, unknown?];
type EffortRow = { model: string; level: string; source: string; ruleId?: string; requested?: string };
type Payload = { route: { primary: { provider: string; model: string }; fallbacks: string[] }; effort: EffortRow[] };

const A = "player-one-dev-fake/echo-32k";
const B = "player-one-dev-fake/echo-64k";

function catalogueOf(refs: string[]) {
  return refs.map((ref) => {
    const slash = ref.indexOf("/");
    return { provider: ref.slice(0, slash), id: ref.slice(slash + 1), contextWindow: 200_000, input: ["text"] };
  });
}

async function simulate(context: Record<string, unknown>): Promise<Payload> {
  const respond = vi.fn();
  await routingHandlers["routing.test"]({
    params: { context },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "routing.test" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as RespondCall;
  expect(ok).toBe(true);
  return payload as Payload;
}

describe("routing.test reports each entry's effective thinking level", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-simulate-effort-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    // Connect the fake provider A and B are on, in this test's own providers.db:
    // the router keeps only connected providers' rows.
    upsertProvider(
      { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
      "operator",
    );
    // A fixture provider is never used by itself (canon/fixture-providers.ts): the operator allows each fake model.
    for (const id of ["echo-32k", "echo-64k", "echo-128k"]) {
      setModelSwitch("chat", `player-one-dev-fake/${id}`, "always");
    }
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue(catalogueOf([A, B]));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names the entry's own level for every row that carries one, primary first", async () => {
    writeRoutingTable({
      rules: [
        { id: "tiers", when: [{ provider: "agent", value: "main" }], use: { models: [`${A}[low]`, `${B}[medium]`] } },
      ],
    });
    const { route, effort } = await simulate({ agentId: "main" });
    // Control: the arrangement took effect before the effort rows are trusted.
    expect(`${route.primary.provider}/${route.primary.model}`).toBe(A);
    expect(route.fallbacks).toEqual([B]);
    expect(effort).toEqual([
      { model: A, level: "low", source: "entry", ruleId: "tiers" },
      { model: B, level: "medium", source: "entry", ruleId: "tiers" },
    ]);
  });

  it("says where a level comes from when the entry carries none", async () => {
    writeRoutingTable({ default: { models: [A, `${B}[high]`] } });
    const { effort } = await simulate({});
    expect(effort.map((row) => row.model)).toEqual([A, B]);
    // The fake provider is uncurated and not a reasoning model: nothing
    // configured, so the catalogue answers off.
    expect(effort[0]).toMatchObject({ model: A, source: "catalogue", level: "off" });
    expect(effort[0].ruleId).toBeUndefined();
    expect(effort[1]).toMatchObject({ model: B, source: "entry", level: "high" });
  });

  it("reports the clamp when an entry asks for a level the model cannot express", async () => {
    // The uncurated base list has no xhigh: the row shows what was asked for.
    writeRoutingTable({ default: { models: [`${A}[xhigh]`] } });
    const { effort } = await simulate({});
    expect(effort).toHaveLength(1);
    expect(effort[0].source).toBe("entry");
    expect(effort[0].requested).toBe("xhigh");
    expect(effort[0].level).not.toBe("xhigh");
  });

  it("parses @profileId + [effort] entries cleanly for both primary and fallbacks", async () => {
    const { saveAuthProfileStore } = await import("../../agents/auth-profiles/store.js");
    const mA = "fx-ag/model-a";
    const mB = "fx-ag/model-b";
    const profileA8 = "fx-ag:via:cliproxy:a8";
    const profileA2 = "fx-ag:via:cliproxy:a2";
    loadModelCatalog.mockResolvedValue(catalogueOf([A, B, mA, mB]));
    saveAuthProfileStore({
      version: 1,
      profiles: {
        [profileA8]: {
          type: "api_key",
          provider: "fx-ag",
          key: "router-key-a8", // secret-scan-ok: inert fixture
          accountKind: "subscription",
          servedModels: ["model-a", "model-b"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a8",
            ref: "a8",
            label: "CLIProxyAPI",
          },
        },
        [profileA2]: {
          type: "api_key",
          provider: "fx-ag",
          key: "router-key-a2", // secret-scan-ok: inert fixture
          accountKind: "subscription",
          servedModels: ["model-a", "model-b"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a2",
            ref: "a2",
            label: "CLIProxyAPI",
          },
        },
      },
      ownerBilling: {
        [profileA8]: {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
        [profileA2]: {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
      },
    });
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => {
        throw new Error("unused");
      },
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default", status: 500 },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    try {
      writeRoutingTable({
        default: {
          models: [`${mA}@${profileA8}[high]`, `${mA}@${profileA2}[high]`, `${mB}@${profileA8}[medium]`],
        },
      });
      const { route, effort } = await simulate({ agentId: "main" });
      expect(`${route.primary.provider}/${route.primary.model}`).toBe(mA);
      expect(route.fallbacks).toEqual([`${mA}@${profileA2}`, `${mB}@${profileA8}`]);
      expect(effort).toEqual([
        { model: `${mA}@${profileA8}`, level: "high", source: "entry" },
        { model: `${mA}@${profileA2}`, level: "high", source: "entry" },
        { model: `${mB}@${profileA8}`, level: "medium", source: "entry" },
      ]);
    } finally {
      clearVirtualAccountAdaptersForTests();
      saveAuthProfileStore({ version: 1, profiles: {} });
    }
  });
});
