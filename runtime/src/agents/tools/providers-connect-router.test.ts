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
const { executeConnectRouter, executeConnectRouterAsOperator } = await import("./providers-connect-router.js");
const { verifyRouterConnectionThroughTurnPath } = await import("./providers-connect-router.verify.js");
type ConnectRouterDeps = NonNullable<Parameters<typeof executeConnectRouter>[2]>;
const { addRouterClientKey } = await import("../../gateway/router-panel/client-key.js");
const { readRouterManagementKeySecret, validateRouterManagementKeyVaultItem } =
  await import("../../gateway/router-panel/vault-key.js");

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
const FAKE_ROTATED_CLIENT = "fake-rotated-client-key-by-test"; // secret-scan-ok: test fake

const HELD_USED_FOR = {
  profileId: "cliproxy:default",
  stepOpen: true,
  rows: [
    {
      kind: "chat",
      label: "Chat",
      place: "not_routable",
      routable: false,
      phrase: "pay_per_use",
      billing: "Pay per use",
      canBill: true,
      held: true as const,
    },
  ],
};

const ROUTABLE_USED_FOR = {
  profileId: "cliproxy:default",
  stepOpen: false,
  rows: [
    {
      kind: "chat",
      label: "Chat",
      place: "routable",
      routable: true,
      phrase: "flat_rate",
      billing: "In your plan",
      canBill: false,
    },
  ],
};

function tokenOf(answer: { message?: string }): string {
  return /confirm: "([^"]+)"/.exec(answer.message ?? "")?.[1] ?? "";
}

function harness(
  over: {
    record?: ProviderRecord;
    addOk?: boolean;
    replaceOk?: boolean;
    routerTakesKey?: boolean;
    restoreVaultThrows?: boolean;
    replaceOldKeyPresent?: boolean;
    removeOk?: boolean;
    replaceVaultThrows?: boolean;
    verifyOk?: boolean;
    connectThrows?: boolean;
    itemProject?: string;
    minted?: boolean;
    oldClientKey?: string;
    nextClientKey?: string;
    discardThrows?: boolean;
    linkThrows?: boolean;
    rowGoneAfterConnect?: boolean;
    namingFails?: boolean;
    usedFor?: typeof HELD_USED_FOR | typeof ROUTABLE_USED_FOR | null;
    replaceConfirm?: Awaited<ReturnType<NonNullable<ConnectRouterDeps["readReplaceConfirm"]>>>;
  } = {},
) {
  const log: string[] = [];
  const namings: string[] = [];
  const refreshes: string[] = [];
  const replaceRouterCalls: Array<{ oldClientKey: string; newClientKey: string; routerRoot: string }> = [];
  const removeRouterCalls: string[] = [];
  const replaceVaultCalls: Array<{ value: string; boundEndpoint: string }> = [];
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

    makeKey: () => over.nextClientKey ?? FAKE_CLIENT,
    store: (async (input: Record<string, unknown>) => {
      log.push("store");
      stores.push(input);
      return { sourceId: "router-minted:cliproxy:default", ref: MINTED_REF, item: {} as never };
    }) as never,
    readMintedKey: (async () => ({
      ok: true as const,
      sourceId: "router-minted:cliproxy:default",
      ref: MINTED_REF,
      item: {} as never,
      boundEndpoint: ENDPOINT,
      value: over.oldClientKey ?? FAKE_CLIENT,
    })) as never,
    replaceStoredKey: (async (input: { value: string; boundEndpoint: string }) => {
      log.push(`replace-vault ${input.value === (over.nextClientKey ?? FAKE_CLIENT)}`);
      replaceVaultCalls.push({ value: input.value, boundEndpoint: input.boundEndpoint });
      if (over.replaceVaultThrows && input.value === (over.nextClientKey ?? FAKE_CLIENT)) {
        throw new Error("Vault is locked");
      }
      if (over.restoreVaultThrows && input.value === (over.oldClientKey ?? FAKE_CLIENT)) {
        throw new Error("Vault is locked");
      }
      return { sourceId: "router-minted:cliproxy:default", ref: MINTED_REF, item: {} as never };
    }) as never,
    discard: async () => {
      log.push("discard");
      if (over.discardThrows) {
        throw new Error("Vault is locked");
      }
    },
    mintedKeyExists: async () => over.minted === true,
    readReplaceConfirm: async () => over.replaceConfirm,
    addKey: async (params: { clientKey: string; managementKeyItemId: string; routerRoot: string }) => {
      log.push(`add ${params.routerRoot} ${params.clientKey === FAKE_CLIENT} ${params.managementKeyItemId}`);
      return over.addOk === false ? { ok: false as const, message: "the router refused" } : { ok: true as const };
    },
    addRotatedKey: async (params: { oldClientKey: string; newClientKey: string; routerRoot: string }) => {
      log.push(`add-rotated ${params.routerRoot}`);
      replaceRouterCalls.push({
        oldClientKey: params.oldClientKey,
        newClientKey: params.newClientKey,
        routerRoot: params.routerRoot,
      });
      if (over.replaceOk === false) {
        return { ok: false as const, message: "the router refused" };
      }
      return { ok: true as const, oldKeyPresent: over.replaceOldKeyPresent ?? true };
    },
    verifyKey: async (params: { clientKey: string }) => {
      log.push(`verify-key ${params.clientKey === (over.nextClientKey ?? FAKE_CLIENT)}`);
      return over.routerTakesKey === false
        ? { ok: false as const, message: "the router refused the new client key on GET /v1/models (HTTP 401)" }
        : { ok: true as const };
    },
    recordRotation: (params: { retiredKey: string; currentKey: string }) => {
      log.push(`record ${params.retiredKey === FAKE_CLIENT ? "old->new" : "new->old"}`);
    },
    removeKey: async (params: { clientKey: string }) => {
      log.push(`remove ${params.clientKey === FAKE_CLIENT}`);
      removeRouterCalls.push(params.clientKey);
      return over.removeOk === false
        ? { ok: false as const, message: "the router could not be reached" }
        : { ok: true as const };
    },
    flushCaches: async () => {
      log.push("flush");
    },
    connect: async (request: Record<string, unknown>) => {
      log.push("connect");
      connects.push(request);
      if (over.connectThrows) {
        throw new Error("providers_failed");
      }
      // providers.connect keeps the row's router-panel meta (mergePreservingRouterPanelMeta).
      if (over.rowGoneAfterConnect) {
        return { profileId: "cliproxy:default" };
      }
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
    verifyLive: async (params: { provider: string; profileId: string; expectedRouterRoot: string }) => {
      log.push(`verify ${params.provider} ${params.profileId} ${params.expectedRouterRoot}`);
      return over.verifyOk === false
        ? {
            ok: false as const,
            message: "the router refused the new client key on GET /v1/models (HTTP 401)",
          }
        : { ok: true as const };
    },
    rollbackConnect: async (params: { provider: string; profileId: string; hadExistingProvider: boolean }) => {
      log.push(`rollback ${params.provider} ${params.profileId} ${params.hadExistingProvider}`);
      if (!params.hadExistingProvider) {
        row = undefined;
      }
      return undefined;
    },
    link: (params: { vaultItemId: string; by: string; grantNamingConsent?: boolean }) => {
      log.push(`link ${params.vaultItemId} ${params.by}${params.grantNamingConsent ? " consent" : ""}`);
      if (over.linkThrows) {
        throw new Error("store write failed");
      }
    },
    nameAccounts: async (provider: string, params: { by: string }) => {
      namings.push(`${provider} ${params.by}`);
      return over.namingFails
        ? { ok: false as const, code: "write_failed" as const, message: "Naming stopped: HTTP 500." }
        : {
            ok: true as const,
            named: [{ ref: "r1", prefix: "a1" }],
            unverified: [],
            skipped: [],
            unknown: ["r9"],
          };
    },
    refreshDiscovery: (provider: string) => {
      refreshes.push(provider);
    },
    readUsedFor: async () => (over.usedFor === null ? undefined : (over.usedFor ?? HELD_USED_FOR)),
  };
  return {
    deps,
    log,
    checks,
    connects,
    stores,
    namings,
    refreshes,
    replaceRouterCalls,
    removeRouterCalls,
    replaceVaultCalls,
  };
}

async function confirmed(deps: ConnectRouterDeps, call: Record<string, unknown> = CALL) {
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
    // The same confirm names the router's accounts, and says other apps on the router will see the names (D-1201).
    expect(String(answer.message)).toContain(
      "name each account behind the router that has no name yet: a1, a2, and so on, and any account added to the router later, until you unlink the key or the router moves",
    );
    expect(String(answer.message)).toContain("Other apps that use this router will see these names too");
    expect(log).toEqual([]);
    expect(checks).toEqual([
      { mode: "owner-held", projectId: "project-a", noProjectId: "00000000-0000-0000-0000-000000000000" },
    ]);
  });

  it("makes the key, adds it to the router, connects it bound to the endpoint and links the management key", async () => {
    const { deps, log, connects, stores, namings } = harness();
    const done = await confirmed(deps);
    // Naming runs after the confirmed connect and link, once.
    expect(namings).toEqual(["cliproxy agent:main"]);
    expect(done.naming).toMatchObject({ ok: true, named: [{ ref: "r1", prefix: "a1" }] });
    expect(String(done.note)).toContain("Named 1 account behind the router (a1)");
    expect(String(done.note)).toContain("1 account were left as they are");
    expect(done).toMatchObject({ status: "ok", profile: "cliproxy:default", baseUrl: ENDPOINT });
    expect(log).toEqual([
      "store",
      "add https://router.example.test true mgmt-1",
      "connect",
      "verify cliproxy cliproxy:default https://router.example.test",
      "link mgmt-1 agent:main consent",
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
    const { deps, log, namings } = harness({ record });
    const done = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(done).toMatchObject({ status: "ok" });
    expect(log.some((entry) => entry.startsWith("link "))).toBe(false);
    // No confirm was asked, so nothing is named: the agent is pointed at name_router_accounts, which asks.
    expect(namings).toEqual([]);
    expect(String(done.note)).toContain("providers name_router_accounts names them (it asks first)");
  });

  it("asks for a one-time confirm and passes acknowledgeReplace when replacing a same-router pasted key (T-1212)", async () => {
    const record: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const replaceConfirm = {
      provider: "cliproxy",
      existingProfileId: "cliproxy:default",
      existingBaseUrl: "https://router.example.test",
      keyLabel: "CLIProxyAPI pasted key",
      isMintedKey: false,
      managementKeyLinked: true,
      syncedAccountCount: 2,
      poolNames: ["Default Pool"],
      fingerprint: "replace-fp-same-router",
    };
    const { deps, connects } = harness({ record, replaceConfirm });
    const first = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(first).toMatchObject({ status: "error", error: "confirm_required" });
    expect(String(first.message)).toContain("https://router.example.test");
    expect(String(first.message)).toContain("CLIProxyAPI pasted key");
    expect(String(first.message)).toContain("loses its places and billing settings");
    expect(connects).toHaveLength(0);

    const token = tokenOf(first as { message?: string }); // secret-scan-ok: confirm token extracted from tool output
    expect(token).toBeTruthy();
    const second = (await executeConnectRouter(
      { ...CALL, confirm: token, reason: "Operator asked to switch to a managed router key" },
      CTX,
      deps,
    )) as Record<string, unknown>;
    expect(second).toMatchObject({ status: "ok", profile: "cliproxy:default" });
    expect(connects[0]).toMatchObject({ acknowledgeReplace: "replace-fp-same-router" });
  });

  it("keeps the connection when naming fails, and says so", async () => {
    const { deps, namings } = harness({ namingFails: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "ok", profile: "cliproxy:default" });
    expect(namings).toHaveLength(1);
    expect(String(done.note)).toContain("Naming the router's accounts did not finish: Naming stopped: HTTP 500.");
  });

  it("names nothing when the management key could not be linked", async () => {
    const { deps, namings } = harness({ linkThrows: true });
    await confirmed(deps);
    expect(namings).toEqual([]);
  });

  it("never moves an existing connection to another router, and touches nothing before saying so", async () => {
    const record: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "https://other-router.example.test/v1",
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const { deps, log, checks } = harness({ record });
    const answer = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "router_elsewhere" });
    expect(String(answer.message)).toContain("other-router.example.test");
    expect(String(answer.message)).toContain("run connect_router again");
    expect(log).toEqual([]);
    expect(checks).toEqual([]);
  });

  it("refuses a second key for the same account before reading the management key", async () => {
    const { deps, log, checks } = harness({ minted: true });
    const answer = (await executeConnectRouter(CALL, CTX, deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "refused" });
    expect(String(answer.message)).toContain("disconnect that account first");
    expect(log).toEqual([]);
    expect(checks).toEqual([]);
  });

  it("says so when the key it made can't be taken out of the Vault", async () => {
    const { deps } = harness({ addOk: false, discardThrows: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "error", error: "router_refused" });
    expect(String(done.message)).toContain("could not be taken out of the Vault (Vault is locked)");
    expect(String(done.message)).toContain("minted-1");
  });

  it("says so after a failed connect when the Vault keeps the key", async () => {
    const { deps } = harness({ connectThrows: true, discardThrows: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "error", error: "connect_failed" });
    expect(String(done.message)).toContain("taken off the router");
    expect(String(done.message)).toContain("could not be taken out of the Vault");
    expect(String(done.message)).not.toContain("It was taken out of the Vault");
  });

  it("reports a management-key link that failed after the connect, and still records the confirm", async () => {
    const { deps } = harness({ linkThrows: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "ok", managementKeyLinked: false });
    expect(String(done.note)).toContain("was not linked (store write failed)");
    expect(String(done.note)).toContain("link_router_key");
    expect(recorded.calls).toEqual([expect.objectContaining({ kind: "providers:connect-router" })]);
  });

  it("never claims the management key is linked when the row is gone", async () => {
    const { deps, log } = harness({ rowGoneAfterConnect: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "ok", managementKeyLinked: false });
    expect(log.some((line) => line.startsWith("link "))).toBe(false);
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
    expect(log).toEqual(["store", "add https://router.example.test true mgmt-1", "discard"]);
  });

  it("takes the key off the router and out of the Vault when the connect fails", async () => {
    const { deps, log } = harness({ connectThrows: true });
    const done = await confirmed(deps);
    expect(done).toMatchObject({ status: "error", error: "connect_failed" });
    expect(log.slice(-3)).toEqual(["connect", "remove true", "discard"]);
    expect(log.some((entry) => entry.startsWith("link "))).toBe(false);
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

  // review-750 P1-2: the operator's own permanent secret-field capture is the management key cliproxy-setup asks for.
  it("takes the operator's permanent secret-field capture as the management key, and reads it", async () => {
    const capture = {
      id: "mgmt-1",
      projectId: "project-a",
      accessMode: "owner-managed",
      creator: { principalType: "operator", principalId: "operator-ui" },
      status: "active",
      currentVersion: 1,
      materialFingerprint: "fp-1",
      policyEpoch: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "router management key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "user-prompt", consumers: ["main"] },
      },
    };
    const vault = {
      getManagedItem: async () => capture,
      readManagedMaterialForValidation: async () => Buffer.from(FAKE_MGMT),
    } as never;
    const { deps, log } = harness();
    const realDeps: ConnectRouterDeps = {
      ...deps,
      validate: (id: string, check: RouterManagementKeyCheck) =>
        validateRouterManagementKeyVaultItem(id, { getService: async () => vault }, check),
      readManagementKey: async (id: string) => {
        const read = await readRouterManagementKeySecret(id, { getService: async () => vault });
        log.push(`read ${read.ok && read.secret === FAKE_MGMT}`);
        return read;
      },
    };
    // The real client-key write, against a router stub: the key it sends is the one the read returned.
    const sent: string[] = [];
    realDeps.addKey = (params) =>
      addRouterClientKey({
        ...params,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          sent.push(String(headers.Authorization));
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      });
    const done = await confirmed(realDeps);
    expect(sent).toEqual([`Bearer ${FAKE_MGMT}`]);
    expect(done).toMatchObject({ status: "ok", managementKeyLinked: true });
    expect(log).toContain("read true");
    // An expiring capture stays refused.
    const expiring = { ...capture, expiresAt: 9_999_999 };
    const refused = (await executeConnectRouter(CALL, CTX, {
      ...deps,
      validate: (id: string, check: RouterManagementKeyCheck) =>
        validateRouterManagementKeyVaultItem(
          id,
          { getService: async () => ({ getManagedItem: async () => expiring }) as never },
          check,
        ),
    })) as Record<string, unknown>;
    expect(refused).toMatchObject({ status: "error", error: "refused" });
  });

  it("never reports Connected when the live turn-path check fails, and undoes the connection and key", async () => {
    const { deps, log, namings } = harness({ verifyOk: false });
    const done = await confirmed(deps as ConnectRouterDeps);
    expect(done).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(String(done.message)).not.toContain("Connected");
    expect(String(done.message)).toContain("HTTP 401");
    expect(String(done.message)).toContain("taken off the router");
    expect(String(done.message)).toContain("taken out of the Vault");
    expect(log).toEqual([
      "store",
      "add https://router.example.test true mgmt-1",
      "connect",
      "verify cliproxy cliproxy:default https://router.example.test",
      "rollback cliproxy cliproxy:default false",
      "remove true",
      "discard",
    ]);
    expect(namings).toEqual([]);
    expect(recorded.calls).toEqual([]);
  });

  it("turn-path verification refuses to send the client key when turn resolution points at another host", async () => {
    const fetchCalls: string[] = [];
    const result = await verifyRouterConnectionThroughTurnPath(
      {
        provider: "cliproxy",
        profileId: "cliproxy:default",
        expectedRouterRoot: "http://127.0.0.1:8317",
      },
      {
        agentDir: "/tmp/test-agent",
        loadConfig: () => ({}),
        ensureModelsJson: async () => ({ agentDir: "/tmp/test-agent", wrote: false }),
        discoverAuthStorage: () => ({}) as never,
        discoverModels: async () => ({ getAll: () => [] }) as never,
        resolveModelWithRegistry: () =>
          ({
            provider: "cliproxy",
            id: "__connect_check__",
            api: "openai-completions",
            baseUrl: "https://providers.1p.dev/v1",
          }) as never,
        resolveAccountConnection: async () => ({
          ok: true,
          provider: "cliproxy",
          profileId: "cliproxy:default",
          apiKey: FAKE_CLIENT, // secret-scan-ok: test fake
        }),
        fetchFn: (async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
          fetchCalls.push(url);
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("instead of http://127.0.0.1:8317") });
    expect(fetchCalls).toEqual([]);
  });

  it("turn-path verification sends GET /v1/models to the resolved router address with the turn-resolved key", async () => {
    const sent: Array<{ url: string; auth?: string }> = [];
    const result = await verifyRouterConnectionThroughTurnPath(
      {
        provider: "cliproxy",
        profileId: "cliproxy:default",
        expectedRouterRoot: "http://127.0.0.1:8317",
      },
      {
        agentDir: "/tmp/test-agent",
        loadConfig: () => ({}),
        ensureModelsJson: async () => ({ agentDir: "/tmp/test-agent", wrote: true }),
        discoverAuthStorage: () => ({}) as never,
        discoverModels: async () => ({ getAll: () => [] }) as never,
        resolveModelWithRegistry: () =>
          ({
            provider: "cliproxy",
            id: "__connect_check__",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:8317/v1",
          }) as never,
        resolveAccountConnection: async () => ({
          ok: true,
          provider: "cliproxy",
          profileId: "cliproxy:default",
          apiKey: FAKE_CLIENT, // secret-scan-ok: test fake
        }),
        fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
          sent.push({ url, auth: headers.Authorization });
          return new Response('{"data":[]}', { status: 200 });
        }) as typeof fetch,
        retryDelaysMs: [],
      },
    );
    expect(result).toEqual({ ok: true });
    expect(sent).toEqual([{ url: "http://127.0.0.1:8317/v1/models", auth: `Bearer ${FAKE_CLIENT}` }]);
  });

  it("refreshes discovery after link succeeds (and skips refresh if linking failed)", async () => {
    const okHarness = harness();
    await confirmed(okHarness.deps);
    expect(okHarness.refreshes).toEqual(["cliproxy"]);

    const failLink = harness({ linkThrows: true });
    const done = await confirmed(failLink.deps);
    expect(done).toMatchObject({ status: "ok", managementKeyLinked: false });
    expect(failLink.refreshes).toEqual([]);
  });

  it("returns usedFor and stepOpen aligned with connect on fresh connect and reconnect", async () => {
    const fresh = harness({ usedFor: HELD_USED_FOR });
    const freshDone = await confirmed(fresh.deps);
    expect(freshDone).toMatchObject({
      status: "ok",
      usedFor: HELD_USED_FOR.rows,
      stepOpen: true,
    });
    expect(String(freshDone.note)).toContain("Held off until the operator confirms them");

    // Reconnect over an existing label that already has routable uses does not claim uses start off.
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const reconnect = harness({ record: existingRow, usedFor: ROUTABLE_USED_FOR });
    const reconnectDone = (await executeConnectRouter(CALL, CTX, reconnect.deps)) as Record<string, unknown>;
    expect(reconnectDone).toMatchObject({
      status: "ok",
      usedFor: ROUTABLE_USED_FOR.rows,
      stepOpen: false,
    });
    expect(String(reconnectDone.note)).toContain("Used automatically now: Chat (In your plan)");
    expect(String(reconnectDone.note)).not.toContain("Every use that can bill starts off");
  });

  it("rotate: true replaces the client key in place on the same router and Vault item without a new confirm when unchanged", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const h = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      usedFor: ROUTABLE_USED_FOR,
    });
    const done = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, h.deps)) as Record<string, unknown>;
    expect(done).toMatchObject({
      status: "ok",
      rotated: true,
      profile: "cliproxy:default",
      clientKey: { ref: MINTED_REF, boundTo: ENDPOINT },
      usedFor: ROUTABLE_USED_FOR.rows,
      stepOpen: false,
    });
    // T-1206: the new key is added beside the old one, Arc switches over, and only then is the old key removed.
    expect(h.replaceRouterCalls).toEqual([
      {
        oldClientKey: FAKE_CLIENT,
        newClientKey: FAKE_ROTATED_CLIENT,
        routerRoot: "https://router.example.test",
      },
    ]);
    expect(h.replaceVaultCalls).toEqual([{ value: FAKE_ROTATED_CLIENT, boundEndpoint: ENDPOINT }]);
    expect(h.stores).toEqual([]);
    expect(h.connects).toEqual([]);
    expect(h.removeRouterCalls).toEqual([FAKE_CLIENT]);
    expect(h.log).toEqual([
      "add-rotated https://router.example.test",
      "verify-key true",
      "replace-vault true",
      "record old->new",
      "flush",
      "verify cliproxy cliproxy:default https://router.example.test",
      "remove true",
    ]);
    expect(String(done.note)).toContain("then removed the previous key from the router");
    expect(JSON.stringify(done)).not.toContain(FAKE_CLIENT);
    expect(JSON.stringify(done)).not.toContain(FAKE_ROTATED_CLIENT);
    expect(JSON.stringify(done)).not.toContain(FAKE_MGMT);
  });

  it("rotate: true rolls back router and Vault to the previous key when live verification fails", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const h = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      verifyOk: false,
    });
    const answer = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, h.deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(String(answer.message)).toContain("The new key was taken off the router again");
    expect(String(answer.message)).toContain("Vault item was restored to the previous key");
    // The old key never left the router: Arc switches back first, and only the new key is taken off.
    expect(h.replaceRouterCalls).toEqual([
      { oldClientKey: FAKE_CLIENT, newClientKey: FAKE_ROTATED_CLIENT, routerRoot: "https://router.example.test" },
    ]);
    expect(h.removeRouterCalls).toEqual([FAKE_ROTATED_CLIENT]);
    expect(h.log.filter((line) => line.startsWith("record"))).toEqual(["record old->new", "record new->old"]);
    expect(h.replaceVaultCalls).toEqual([
      { value: FAKE_ROTATED_CLIENT, boundEndpoint: ENDPOINT },
      { value: FAKE_CLIENT, boundEndpoint: ENDPOINT },
    ]);
  });

  it("rotate: true leaves Vault untouched if router PATCH fails, and refuses when no minted key exists", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const refusedRouter = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      replaceOk: false,
    });
    const refused = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, refusedRouter.deps)) as Record<
      string,
      unknown
    >;
    expect(refused).toMatchObject({ status: "error", error: "router_refused" });
    expect(refusedRouter.replaceVaultCalls).toEqual([]);

    const noMinted = harness({ record: existingRow, minted: false });
    const missing = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, noMinted.deps)) as Record<
      string,
      unknown
    >;
    expect(missing).toMatchObject({ status: "error", error: "not_minted" });
    expect(noMinted.checks).toEqual([]);
  });

  // review-829 P2-1, as rotation now works (T-1206): when live verification fails and the Vault can't be switched back,
  // Arc keeps the new key and both keys stay on the router, so nothing is refused.
  it("rotate: true keeps the new key and both keys on the router when live verify fails and the Vault can't be restored", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const h = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      verifyOk: false,
      restoreVaultThrows: true,
    });
    const answer = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, h.deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(String(answer.message)).toContain("Rotated, live check failed");
    expect(String(answer.message)).toContain("both keys stay on the router");
    expect(h.replaceVaultCalls).toEqual([
      { value: FAKE_ROTATED_CLIENT, boundEndpoint: ENDPOINT },
      { value: FAKE_CLIENT, boundEndpoint: ENDPOINT },
    ]);
    expect(h.removeRouterCalls).toEqual([]);
    expect(h.log.filter((line) => line.startsWith("record"))).toEqual(["record old->new"]);
  });

  it("rotate: true touches nothing in Arc when the router does not take the new key, and takes it off again", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const h = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      routerTakesKey: false,
    });
    const answer = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, h.deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(String(answer.message)).toContain("Nothing was rotated: the router did not take the new key");
    expect(h.replaceVaultCalls).toEqual([]);
    expect(h.removeRouterCalls).toEqual([FAKE_ROTATED_CLIENT]);
    expect(h.log.some((line) => line.startsWith("record") || line === "flush")).toBe(false);
  });

  // review-829 P2-2: when old key was already removed from the router, NEVER re-add it: keep new in both places and report.
  it("rotate: true keeps the new key and never re-adds an already-removed old key when live verify fails", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const h = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      replaceOldKeyPresent: false,
      verifyOk: false,
    });
    const answer = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, h.deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "client_key_not_live" });
    expect(String(answer.message)).toContain("Rotated, live check failed");
    expect(String(answer.message)).toContain("old key was already gone from the router");
    expect(String(answer.message)).toContain("new key stays in both places");
    // Only the add ran; the rollback never put the old key back onto the router!
    expect(h.replaceRouterCalls).toEqual([
      { oldClientKey: FAKE_CLIENT, newClientKey: FAKE_ROTATED_CLIENT, routerRoot: "https://router.example.test" },
    ]);
    expect(h.removeRouterCalls).toEqual([]);
    // Vault stays on the new key (matching what the router holds).
    expect(h.replaceVaultCalls).toEqual([{ value: FAKE_ROTATED_CLIENT, boundEndpoint: ENDPOINT }]);

    // When Vault replace itself fails while old was already gone, remove new instead of patching old back.
    const vaultFail = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      replaceOldKeyPresent: false,
      replaceVaultThrows: true,
    });
    const vaultFailAnswer = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, vaultFail.deps)) as Record<
      string,
      unknown
    >;
    expect(vaultFailAnswer).toMatchObject({ status: "error", error: "vault_replace_failed" });
    expect(vaultFail.replaceRouterCalls).toEqual([
      { oldClientKey: FAKE_CLIENT, newClientKey: FAKE_ROTATED_CLIENT, routerRoot: "https://router.example.test" },
    ]);
    expect(vaultFail.removeRouterCalls).toEqual([FAKE_ROTATED_CLIENT]);
  });

  // review-829 P3-1: when Vault replace fails and router revert also fails, tell the operator how to repair.
  it("rotate: true tells the operator to remove the extra key when the Vault replace and taking the new key off both fail", async () => {
    const existingRow: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: ENDPOINT,
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
    };
    const h = harness({
      record: existingRow,
      minted: true,
      oldClientKey: FAKE_CLIENT,
      nextClientKey: FAKE_ROTATED_CLIENT,
      replaceVaultThrows: true,
      removeOk: false,
    });
    const answer = (await executeConnectRouter({ ...CALL, rotate: true }, CTX, h.deps)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "vault_replace_failed" });
    expect(String(answer.message)).toContain("the previous key was never removed");
    expect(String(answer.message)).toContain("remove the extra client key in CLIProxyAPI's panel");
  });
});

// connectRouterAsOperator (T-992c9b4b8aec): an operator extension's connect for the hosted router. The same steps as
// connect_router after its confirm (one shared core), with no confirm, the operator's own management-key check, and
// idempotent when it is already connected there.
describe("connectRouterAsOperator", () => {
  const OP_CALL = { baseUrl: "https://router.example.test", managementKeyRef: CALL.managementKey };

  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
  });

  function strip(request: Record<string, unknown>): Record<string, unknown> {
    const { requestedBy: _by, requestedFrom: _from, requestedRunId: _runId, ...rest } = request;
    return rest;
  }

  it("gives the same row, minted key and link as connect_router, with no confirm", async () => {
    const agent = harness();
    const agentDone = await confirmed(agent.deps);
    expect(agentDone).toMatchObject({ status: "ok" });

    const op = harness();
    const audits: string[] = [];
    const opDone = await executeConnectRouterAsOperator("player-one-cloud", OP_CALL, {
      ...op.deps,
      audit: (line) => audits.push(line),
    });
    expect(opDone).toEqual({
      ok: true,
      provider: "cliproxy",
      profileId: "cliproxy:default",
      baseUrl: ENDPOINT,
      clientKeyRef: MINTED_REF,
      managementKeyLinked: true,
      alreadyConnected: false,
    });
    // The same steps in the same order: store, add to the router, connect, prove live, link with naming consent.
    expect(op.log.map((line) => line.replace("operator-extension:player-one-cloud", "BY"))).toEqual(
      agent.log.map((line) => line.replace("agent:main", "BY")),
    );
    expect(op.log).toContain("link mgmt-1 operator-extension:player-one-cloud consent");
    // The same connection request (a CLIProxyAPI row at this endpoint, the minted key's ref, billing held).
    expect(op.connects.map(strip)).toEqual(agent.connects.map(strip));
    expect(op.connects[0]).toMatchObject({ requestedBy: "operator-extension:player-one-cloud", holdBillingUses: true });
    // The same minted key: bound to this endpoint. The operator's has no chat project; the agent's belongs to its chat's.
    expect(op.stores).toEqual([{ ...agent.stores[0], projectId: undefined }]);
    expect(op.stores[0]).toMatchObject({ provider: "cliproxy", label: "default", boundEndpoint: ENDPOINT });
    expect(op.namings).toEqual(["cliproxy operator-extension:player-one-cloud"]);
    // No confirm, and the management key is checked as the operator's own link is.
    expect(op.checks).toEqual([{ mode: "operator-link" }]);
    expect(recorded.calls).toHaveLength(1); // the agent's confirm only
    expect(audits).toEqual([
      "evt=router-operator-connect plugin=player-one-cloud host=router.example.test provider=cliproxy",
    ]);
    // No key value in the result or the audit line.
    expect(JSON.stringify(opDone)).not.toContain(FAKE_CLIENT);
    expect(audits.join("\n")).not.toContain(FAKE_CLIENT);
  });

  it("changes nothing when it is already connected there with a key Arc made and this management key", async () => {
    const op = harness({
      minted: true,
      record: {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: ENDPOINT,
        enabled: true,
        discovery: true,
        position: 0,
        meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
      },
    });
    const answer = await executeConnectRouterAsOperator("player-one-cloud", OP_CALL, {
      ...op.deps,
      findMintedKeyRef: async () => MINTED_REF,
    });
    expect(answer).toEqual({
      ok: true,
      provider: "cliproxy",
      profileId: "cliproxy:default",
      baseUrl: ENDPOINT,
      clientKeyRef: MINTED_REF,
      managementKeyLinked: true,
      alreadyConnected: true,
    });
    expect(op.log).toEqual([]);
  });

  it("never moves a row at another address, and never makes a second key", async () => {
    const elsewhere = harness({
      record: {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://other-router.example.test/v1",
        enabled: true,
        discovery: true,
        position: 0,
      },
    });
    const moved = await executeConnectRouterAsOperator("player-one-cloud", OP_CALL, elsewhere.deps);
    expect(moved).toMatchObject({ ok: false, code: "router_elsewhere" });
    expect(elsewhere.log).toEqual([]);

    const half = harness({ minted: true });
    const again = await executeConnectRouterAsOperator("player-one-cloud", OP_CALL, half.deps);
    expect(again).toMatchObject({ ok: false, code: "refused" });
    expect(half.log).toEqual([]);
  });

  it("undoes the key when the router refuses it, and answers with the agent tool's code", async () => {
    const op = harness({ addOk: false });
    const answer = await executeConnectRouterAsOperator("player-one-cloud", OP_CALL, op.deps);
    expect(answer).toMatchObject({ ok: false, code: "router_refused" });
    expect(op.log).toEqual(["store", "add https://router.example.test true mgmt-1", "discard"]);
    expect(JSON.stringify(answer)).not.toContain(FAKE_CLIENT);
  });

  it("refuses bad input before anything is read", async () => {
    const op = harness();
    expect(await executeConnectRouterAsOperator("player-one-cloud", { baseUrl: "" }, op.deps)).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
    expect(
      await executeConnectRouterAsOperator(
        "player-one-cloud",
        { ...OP_CALL, baseUrl: "https://router.example.test/?x=1" },
        op.deps,
      ),
    ).toMatchObject({ ok: false, code: "invalid_params" });
    expect(op.checks).toEqual([]);
    expect(op.log).toEqual([]);
  });
});
