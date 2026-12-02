import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterManagementKeyCheck, RouterVaultValidationResult } from "../../gateway/router-panel/vault-key.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultStoredItem } from "../../vault/types.js";
import type { ProviderRecord } from "../providers/store.js";

// providers action=link_router_key (T-4c1e8a7d2b90): a trusted agent links an owner-held Vault item as a router's
// management key only through the confirm step; a sandboxed session and another project's item are refused, and the
// key's value is never read or shown.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { executeLinkRouterKey } = await import("./providers-router-key.js");
const { validateRouterManagementKeyVaultItem } = await import("../../gateway/router-panel/vault-key.js");
const { createProvidersTool } = await import("./providers.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const CALL = {
  action: "link_router_key",
  provider: "cliproxy",
  vaultItem: { source: "vault", provider: "player-one", id: "item-1" },
};
const ROUTER: ProviderRecord = {
  id: "cliproxy",
  type: "cliproxy",
  baseUrl: "https://router.example.test/v1",
  enabled: true,
  discovery: true,
  position: 0,
};

function tokenOf(answer: { message?: string }): string {
  return /confirm: "([^"]+)"/.exec(answer.message ?? "")?.[1] ?? "";
}

function harness(over: { fingerprint?: string; project?: string; itemProject?: string; record?: ProviderRecord } = {}) {
  const checks: RouterManagementKeyCheck[] = [];
  const links: Array<{ vaultItemId: string; by: string }> = [];
  const deps = {
    getProvider: (id: string) => (id === (over.record ?? ROUTER).id ? (over.record ?? ROUTER) : undefined),
    projectOf: () => over.project ?? "project-a",
    validate: async (itemId: string, check: RouterManagementKeyCheck): Promise<RouterVaultValidationResult> => {
      checks.push(check);
      if (check.mode === "owner-held" && over.itemProject && over.itemProject !== check.projectId) {
        return { ok: false, code: "unsafe_provenance", message: "This Vault item belongs to another project" };
      }
      return {
        ok: true,
        item: { id: itemId, name: "1p-provider management key" },
        facts: {
          kind: "api-key",
          sourceType: "agent-import",
          version: 1,
          materialFingerprint: over.fingerprint ?? "fp-1",
        },
      };
    },
    link: (params: { vaultItemId: string; by: string }) => {
      links.push({ vaultItemId: params.vaultItemId, by: params.by });
    },
  };
  return { deps, checks, links };
}

describe("providers link_router_key", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
  });

  it("asks to confirm first, naming the item, the router and what a management key can do, and links nothing", async () => {
    const { deps, links, checks } = harness();
    const answer = (await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "confirm_required" });
    expect(tokenOf(answer)).toMatch(/^confirm-/);
    expect(String(answer.message)).toContain('"1p-provider management key" (item-1)');
    expect(String(answer.message)).toContain("router.example.test");
    expect(String(answer.message)).toContain("agent-import");
    expect(links).toEqual([]);
    // An owner-held check in the chat's own project: any provenance, never another project's item.
    expect(checks).toEqual([
      { mode: "owner-held", projectId: "project-a", noProjectId: "00000000-0000-0000-0000-000000000000" },
    ]);
    expect(String(answer.message)).toContain("api-key item");
  });

  it("links the item once the same call comes back with the token and a reason, and records the confirm", async () => {
    const { deps, links } = harness();
    const first = (await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>;
    const done = (await executeLinkRouterKey(
      { ...CALL, confirm: tokenOf(first), reason: "Frank asked to see the router's usage" },
      CTX,
      deps,
    )) as Record<string, unknown>;
    expect(done).toMatchObject({ status: "ok", provider: "cliproxy", item: { id: "item-1" } });
    expect(links).toEqual([{ vaultItemId: "item-1", by: "agent:main" }]);
    expect(recorded.calls).toEqual([
      expect.objectContaining({
        kind: "providers:link-router-key",
        data: expect.objectContaining({ vaultItemId: "item-1" }),
      }),
    ]);
  });

  it("asks for a reason without spending the token", async () => {
    const { deps, links } = harness();
    const first = (await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>;
    const token = tokenOf(first); // secret-scan-ok: a one-time confirm token from the test
    const noReason = (await executeLinkRouterKey({ ...CALL, confirm: token }, CTX, deps)) as Record<string, unknown>;
    expect(noReason).toMatchObject({ error: "confirm_reason_required" });
    const done = (await executeLinkRouterKey({ ...CALL, confirm: token, reason: "linking it" }, CTX, deps)) as Record<
      string,
      unknown
    >;
    expect(done.status).toBe("ok");
    expect(links).toHaveLength(1);
  });

  it("asks again when the item's secret changed after the token was issued", async () => {
    const before = harness({ fingerprint: "fp-1" });
    const first = (await executeLinkRouterKey(CALL, CTX, before.deps)) as Record<string, unknown>;
    const after = harness({ fingerprint: "fp-2" });
    const again = (await executeLinkRouterKey(
      { ...CALL, confirm: tokenOf(first), reason: "linking it" },
      CTX,
      after.deps,
    )) as Record<string, unknown>;
    expect(again).toMatchObject({ error: "confirm_required" });
    expect(after.links).toEqual([]);
  });

  it("a token works for this exact call only: another item asks again", async () => {
    const { deps, links } = harness();
    const first = (await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>;
    const other = (await executeLinkRouterKey(
      {
        ...CALL,
        vaultItem: { source: "vault", provider: "player-one", id: "item-2" },
        confirm: tokenOf(first),
        reason: "x",
      },
      CTX,
      deps,
    )) as Record<string, unknown>;
    expect(other).toMatchObject({ error: "confirm_required" });
    expect(links).toEqual([]);
  });

  it("refuses a sandboxed session before reading anything", async () => {
    const { deps, links, checks } = harness();
    const answer = (await executeLinkRouterKey(CALL, { ...CTX, sandboxed: true }, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
    expect(checks).toEqual([]);
    expect(links).toEqual([]);
  });

  it("refuses another project's item, even with a confirm", async () => {
    const { deps, links } = harness({ project: "project-a", itemProject: "project-b" });
    const answer = (await executeLinkRouterKey({ ...CALL, confirm: "confirm-x", reason: "x" }, CTX, deps)) as Record<
      string,
      unknown
    >;
    expect(answer).toMatchObject({ status: "error", error: "refused" });
    expect(links).toEqual([]);
  });

  it("refuses a connection that is not a CLIProxyAPI router", async () => {
    const { deps, links } = harness({ record: { ...ROUTER, id: "anthropic", type: "anthropic" } });
    const answer = (await executeLinkRouterKey({ ...CALL, provider: "anthropic" }, CTX, deps)) as Record<
      string,
      unknown
    >;
    expect(answer).toMatchObject({ status: "error", error: "not_router" });
    expect(links).toEqual([]);
  });

  it("never reads the key: the tool's source holds no Vault material read", async () => {
    const fs = await import("node:fs");
    const source = fs.readFileSync(new URL("./providers-router-key.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/readRouterManagementKeySecret|readManagedMaterial|resolveVault|getSecret/u);
  });
});

// Against the real validator and a mock Vault: what the token is bound to, and the project rule (review of #683).
describe("providers link_router_key, bound to the session, the call, the item and the router", () => {
  type World = { item: VaultStoredItem; record: ProviderRecord; project: string; links: string[]; material: string };

  function item(over: Partial<VaultStoredItem> = {}): VaultStoredItem {
    return {
      id: "item-1",
      accessMode: "operator-managed",
      creator: { principalType: "agent", principalId: "main" },
      status: "active",
      currentVersion: 1,
      materialFingerprint: "fp-1",
      policyEpoch: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      projectId: "project-a",
      ...over,
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Owner router key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "agent-import", consumers: ["main"] },
      },
    } as VaultStoredItem;
  }

  function world(): { state: World; deps: Parameters<typeof executeLinkRouterKey>[2] } {
    const state: World = {
      item: item(),
      record: { ...ROUTER },
      project: "project-a",
      links: [],
      material: "dummy-management-key-value", // secret-scan-ok: inert fixture
    };
    const service = {
      getManagedItem: async () => state.item,
      readManagedMaterialForValidation: async () => Buffer.from(state.material, "utf8"),
    } as unknown as VaultService;
    return {
      state,
      deps: {
        getProvider: (id: string) => (id === state.record.id ? state.record : undefined),
        projectOf: () => state.project,
        validate: (id: string, check: RouterManagementKeyCheck) =>
          validateRouterManagementKeyVaultItem(id, { getService: async () => service }, check),
        link: (params: { vaultItemId: string }) => {
          state.links.push(params.vaultItemId);
        },
      },
    };
  }

  async function tokenFor(deps: Parameters<typeof executeLinkRouterKey>[2], call = CALL, ctx = CTX): Promise<string> {
    return tokenOf((await executeLinkRouterKey(call, ctx, deps)) as { message?: string });
  }

  const confirmed = (token: string) => ({ ...CALL, confirm: token, reason: "linking it" });

  beforeEach(() => {
    clearConfirmTokensForTest();
  });

  it("links with the real validator when nothing changed (the baseline for the cases below)", async () => {
    const { state, deps } = world();
    const done = (await executeLinkRouterKey(confirmed(await tokenFor(deps)), CTX, deps)) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(state.links).toEqual(["item-1"]);
  });

  it("a token from another chat does not confirm here", async () => {
    const { state, deps } = world();
    const token = await tokenFor(deps, CALL, { ...CTX, sessionKey: "agent:main:other" });
    const answer = (await executeLinkRouterKey(confirmed(token), CTX, deps)) as Record<string, unknown>;
    expect(answer.error).toBe("confirm_required");
    expect(state.links).toEqual([]);
  });

  it("a token for another call with the same item does not confirm this one", async () => {
    const { state, deps } = world();
    const token = await tokenFor(deps, { ...CALL, provider: "cliproxy" } as typeof CALL);
    const { provider: _provider, ...withoutProvider } = CALL;
    const answer = (await executeLinkRouterKey(
      { ...withoutProvider, confirm: token, reason: "x" },
      CTX,
      deps,
    )) as Record<string, unknown>;
    expect(answer.error).toBe("confirm_required");
    expect(state.links).toEqual([]);
  });

  it("asks again when the item gets a new version, the router's link changes, or its address moves", async () => {
    for (const change of [
      (state: World) => {
        state.item = item({ currentVersion: 2 });
      },
      (state: World) => {
        state.record = { ...state.record, meta: { routerPanel: { managementKeyVaultItemId: "item-0" } } };
      },
      (state: World) => {
        state.record = { ...state.record, baseUrl: "https://elsewhere.example.test/v1" };
      },
    ]) {
      clearConfirmTokensForTest();
      const { state, deps } = world();
      const token = await tokenFor(deps);
      change(state);
      const answer = (await executeLinkRouterKey(confirmed(token), CTX, deps)) as Record<string, unknown>;
      expect(answer.error).toBe("confirm_required");
      expect(state.links).toEqual([]);
    }
  });

  it("an item with no project counts as the default project's: refused from another project's chat", async () => {
    const { state, deps } = world();
    state.item = item({ projectId: undefined });
    const answer = (await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "refused" });
    state.project = "00000000-0000-0000-0000-000000000000";
    expect(((await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>).error).toBe("confirm_required");
  });

  it("refuses a blank or placeholder Vault item up front at link time", async () => {
    for (const bad of ["", "   ", "undefined", "vault:item-1", "${MANAGEMENT_KEY}"]) {
      const { state, deps } = world();
      state.material = bad;
      const answer = (await executeLinkRouterKey(CALL, CTX, deps)) as Record<string, unknown>;
      expect(answer, JSON.stringify(bad)).toMatchObject({ status: "error", error: "refused" });
      expect(state.links).toEqual([]);
    }
  });

  it("the providers tool passes a sandboxed session through, so it is refused there too", async () => {
    const answer = (await createProvidersTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      sandboxed: true,
    }).execute("call", CALL)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
  });
});
