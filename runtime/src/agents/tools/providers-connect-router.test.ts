import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterManagementKeyCheck, RouterVaultValidationResult } from "../../gateway/router-panel/vault-key.js";
import type { ProviderRecord } from "../providers/store.js";

// providers action=connect_router (T-ed83194ae649): Arc makes a router's client key itself, bound to one endpoint and
// held by no agent, after one confirm naming the management key and the router's host. A sandboxed session is refused,
// and a failure after the key is made takes it back off the router and out of the Vault.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { executeConnectRouter } = await import("./providers-connect-router.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const CALL = {
  action: "connect_router",
  baseUrl: "https://router.example.test",
  managementKey: { source: "vault", provider: "player-one", id: "mgmt-1" },
};
const ENDPOINT = "https://router.example.test/v1";
const MINTED_REF = { source: "vault" as const, provider: "player-one" as const, id: "minted-1" };
const FAKE_MGMT = "fake-management-key"; // secret-scan-ok: test fake
const FAKE_CLIENT = "fake-client-key-made-by-the-test"; // secret-scan-ok: test fake

function tokenOf(answer: { message?: string }): string {
  return /confirm: "([^"]+)"/.exec(answer.message ?? "")?.[1] ?? "";
}

function harness(
  over: { record?: ProviderRecord; addOk?: boolean; connectThrows?: boolean; itemProject?: string } = {},
) {
  const log: string[] = [];
  const checks: RouterManagementKeyCheck[] = [];
  const connects: Array<Record<string, unknown>> = [];
  const stores: Array<Record<string, unknown>> = [];
  let row = over.record;
  const deps = {
    getProvider: (id: string) => (row && row.id === id ? row : undefined),
    projectOf: () => "project-a",
    validate: async (itemId: string, check: RouterManagementKeyCheck): Promise<RouterVaultValidationResult> => {
      checks.push(check);
      if (over.itemProject && check.mode === "owner-held" && over.itemProject !== check.projectId) {
        return { ok: false, code: "unsafe_provenance", message: "This Vault item belongs to another project" };
      }
      return {
        ok: true,
        item: { id: itemId, name: "router management key" },
        facts: { kind: "api-key", sourceType: "agent-import", version: 1, materialFingerprint: "fp-1" },
      };
    },
    readManagementKey: async () => {
      log.push("read-mgmt");
      return { ok: true as const, secret: FAKE_MGMT };
    },
    makeKey: () => FAKE_CLIENT,
    store: (async (input: Record<string, unknown>) => {
      log.push("store");
      stores.push(input);
      return { sourceId: "router-minted:cliproxy:default", ref: MINTED_REF, item: {} as never };
    }) as never,
    discard: async () => {
      log.push("discard");
    },
    addKey: async (params: { clientKey: string; managementKey: string; routerRoot: string }) => {
      log.push(`add ${params.routerRoot} ${params.clientKey === FAKE_CLIENT} ${params.managementKey === FAKE_MGMT}`);
      return over.addOk === false ? { ok: false as const, message: "the router refused" } : { ok: true as const };
    },
    removeKey: async (params: { clientKey: string }) => {
      log.push(`remove ${params.clientKey === FAKE_CLIENT}`);
      return { ok: true as const };
    },
    connect: async (request: Record<string, unknown>) => {
      log.push("connect");
      connects.push(request);
      if (over.connectThrows) {
        throw new Error("providers_failed");
      }
      // providers.connect keeps the row's router-panel meta (mergePreservingRouterPanelMeta).
      row = {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: ENDPOINT,
        enabled: true,
        discovery: true,
        position: 0,
        ...(row?.meta ? { meta: row.meta } : {}),
      };
      return { profileId: "cliproxy:default" };
    },
    link: (params: { vaultItemId: string; by: string }) => {
      log.push(`link ${params.vaultItemId} ${params.by}`);
    },
  };
  return { deps, log, checks, connects, stores };
}

async function confirmed(deps: ReturnType<typeof harness>["deps"], call: Record<string, unknown> = CALL) {
  const first = (await executeConnectRouter(call, CTX, deps)) as Record<string, unknown>;
  expect(first).toMatchObject({ status: "error", error: "confirm_required" });
  return (await executeConnectRouter(
    { ...call, confirm: tokenOf(first), reason: "connect our own router" },
    CTX,
    deps,
  )) as Record<string, unknown>;
}

describe("providers connect_router", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
  });

  it("asks to confirm first, naming the management key and the router's host, and does nothing else", async () => {
    const { deps, log, checks } = harness();
    const answer = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "confirm_required" });
    expect(String(answer.message)).toContain('"router management key" (mgmt-1)');
    expect(String(answer.message)).toContain("router.example.test");
    expect(String(answer.message)).toContain(ENDPOINT);
    expect(log).toEqual([]);
    expect(checks).toEqual([
      { mode: "owner-held", projectId: "project-a", noProjectId: "00000000-0000-0000-0000-000000000000" },
    ]);
  });

  it("makes the key, adds it to the router, connects it bound to the endpoint and links the management key", async () => {
    const { deps, log, connects, stores } = harness();
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "ok", profile: "cliproxy:default", baseUrl: ENDPOINT });
    expect(log).toEqual([
      "read-mgmt",
      "store",
      "add https://router.example.test true true",
      "connect",
      "link mgmt-1 agent:main",
    ]);
    expect(stores).toEqual([
      { provider: "cliproxy", label: "default", value: FAKE_CLIENT, boundEndpoint: ENDPOINT, projectId: "project-a" },
    ]);
    expect(connects[0]).toMatchObject({
      provider: { id: "cliproxy", baseUrl: ENDPOINT },
      credentialRef: MINTED_REF,
      requestedBy: "main",
      holdBillingUses: true,
    });
    // The value Arc made never reaches the chat.
    expect(JSON.stringify(done)).not.toContain(FAKE_CLIENT);
    expect(JSON.stringify(done)).not.toContain(FAKE_MGMT);
    expect(recorded.calls).toEqual([expect.objectContaining({ kind: "providers:connect-router" })]);
  });

  it("asks nothing more when the router is already connected there with that management key", async () => {
    const record: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const { deps, log } = harness({ record });
    const done = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(done).toMatchObject({ status: "ok" });
    expect(log).not.toContain("link mgmt-1 agent:main");
  });

  it("still asks when the row's router is at another address", async () => {
    const record: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "https://other-router.example.test/v1",
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const { deps } = harness({ record });
    const answer = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ error: "confirm_required" });
  });

  it("still asks when the row's router has another management key linked", async () => {
    const record: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-other" } },
    };
    const { deps } = harness({ record });
    const answer = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ error: "confirm_required" });
  });

  it("refuses a sandboxed session before anything", async () => {
    const { deps, log, checks } = harness();
    const answer = (await executeConnectRouter(CALL, { ...CTX, sandboxed: true }, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
    expect(log).toEqual([]);
    expect(checks).toEqual([]);
  });

  it("refuses a management key from another project", async () => {
    const { deps, log } = harness({ itemProject: "project-b" });
    const answer = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "refused" });
    expect(log).toEqual([]);
  });

  it.each([
    ["plain http to another computer", "http://router.example.test"],
    ["credentials in the address", "https://user:pw@router.example.test"], // pii-ok: a userinfo URL the test refuses
    ["a query", "https://router.example.test/?x=1"],
    ["a fragment", "https://router.example.test/#x"],
    ["not a URL", "router"],
  ])("refuses %s", async (_name, baseUrl) => {
    const { deps, log } = harness();
    const answer = (await executeConnectRouter({ ...CALL, baseUrl }, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "invalid_params" });
    expect(log).toEqual([]);
  });

  it("takes only a CLIProxyAPI router", async () => {
    const { deps } = harness();
    const answer = (await executeConnectRouter({ ...CALL, provider: "openai" }, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ error: "invalid_params" });
  });

  it("drops the key from the Vault when the router refuses it, and connects nothing", async () => {
    const { deps, log } = harness({ addOk: false });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "error", error: "router_refused" });
    expect(log).toEqual(["read-mgmt", "store", "add https://router.example.test true true", "discard"]);
  });

  it("takes the key off the router and out of the Vault when the connect fails", async () => {
    const { deps, log } = harness({ connectThrows: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "error", error: "connect_failed" });
    expect(log.slice(-3)).toEqual(["connect", "remove true", "discard"]);
    expect(log).not.toContain("link mgmt-1 agent:main");
  });

  it("asks again when the router's address changes after the token was issued", async () => {
    const { deps, log } = harness();
    const first = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    const moved = (await executeConnectRouter(
      { ...CALL, baseUrl: "https://elsewhere.example.test", confirm: tokenOf(first), reason: "connect it" },
      CTX,
      deps,
    )) as Record<string, unknown>;
    expect(moved).toMatchObject({ error: "confirm_required" });
    expect(log).toEqual([]);
  });
});
