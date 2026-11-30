import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterManagementKeyCheck, RouterVaultValidationResult } from "../../gateway/router-panel/vault-key.js";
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
        facts: { sourceType: "agent-import", version: 1, materialFingerprint: over.fingerprint ?? "fp-1" },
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
    expect(checks).toEqual([{ mode: "owner-held", projectId: "project-a" }]);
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
