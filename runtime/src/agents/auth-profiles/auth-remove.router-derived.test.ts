import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";

const routerRemoveSpy = vi.hoisted(() => ({
  events: [] as string[],
  calls: [] as Array<Record<string, unknown>>,
  result: [] as Array<{ label: string; message: string }>,
}));

vi.mock("../../gateway/router-panel/client-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/router-panel/client-key.js")>()),
  removeRouterMintedClientKeysOnDisconnect: async (params: Record<string, unknown>) => {
    routerRemoveSpy.events.push("router-remove");
    routerRemoveSpy.calls.push(params);
    return routerRemoveSpy.result;
  },
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: async () => {
    routerRemoveSpy.events.push("vault-delete");
    return ["minted-1"];
  },
}));
vi.mock("./auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-config-patch.js")>()),
  // flushAuthCaches sends SIGUSR2 to process.pid, which terminates a Vitest worker without a handler.
  flushAuthCaches: vi.fn(),
}));

const { handleOnboardAuthRemove, ROUTER_DERIVED_REMOVE_REFUSED, routerDerivedRemoveConfirmText } =
  await import("./auth-remove.js");
const { deleteAuthProfile } = await import("./profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots } = await import("./store.js");

// Router full integration, S3: a router's derived account goes when the router stops listing it, or with the whole
// connection; the single-account Remove refuses it before it writes anything.

const KEY_REF = { source: "vault", provider: "player-one", id: "item-cliproxy-client" };

describe("removing one account", () => {
  let stateDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;
  let previousStateDir: string | undefined;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  beforeEach(() => {
    routerRemoveSpy.events = [];
    routerRemoveSpy.calls = [];
    routerRemoveSpy.result = [];
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-remove-derived-"));
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    const agentDir = path.join(stateDir, "agents", "default", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
          "cliproxy:a1": {
            type: "api_key",
            provider: "cliproxy",
            keyRef: KEY_REF,
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1" },
          },
          "cliproxy:hand": { type: "api_key", provider: "cliproxy", keyRef: { ...KEY_REF, id: "operator-own" } },
        },
      }),
      "utf8",
    );
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const profiles = () => Object.keys((JSON.parse(fs.readFileSync(authPath, "utf8")) as { profiles: object }).profiles);

  it("refuses a router's derived account and leaves the store as it was", async () => {
    const result = await handleOnboardAuthRemove({ profileId: "cliproxy:a1", stateDir, log: log as never });
    expect(result).toEqual({ ok: false, error: ROUTER_DERIVED_REMOVE_REFUSED });
    expect(profiles().toSorted()).toEqual(["cliproxy:a1", "cliproxy:default", "cliproxy:hand"]);
  });

  it("asks to remove the connection's own account together with its derived ones, naming how many", async () => {
    for (const removeDerivedCount of [undefined, 0, 2]) {
      const result = await handleOnboardAuthRemove({
        profileId: "cliproxy:default",
        removeDerivedCount,
        stateDir,
        log: log as never,
      });
      expect(result, String(removeDerivedCount)).toEqual({
        ok: false,
        error: routerDerivedRemoveConfirmText(1),
        confirm: { derivedCount: 1, derivedProfiles: ["cliproxy:a1"] },
      });
    }
    expect(profiles().toSorted()).toEqual(["cliproxy:a1", "cliproxy:default", "cliproxy:hand"]);
  });

  it("removes the connection and its derived accounts in one write, only for the confirmed count", async () => {
    const agentDir = path.dirname(authPath);
    const unconfirmed = { status: "derived_unconfirmed", derivedProfiles: ["cliproxy:a1"] };
    expect(await deleteAuthProfile({ profileId: "cliproxy:default", agentDir })).toEqual(unconfirmed);
    expect(await deleteAuthProfile({ profileId: "cliproxy:default", agentDir, withDerivedCount: 2 })).toEqual(
      unconfirmed,
    );
    expect(profiles().toSorted()).toEqual(["cliproxy:a1", "cliproxy:default", "cliproxy:hand"]);
    expect(await deleteAuthProfile({ profileId: "cliproxy:default", agentDir, withDerivedCount: 1 })).toMatchObject({
      status: "deleted",
    });
    expect(profiles()).toEqual(["cliproxy:hand"]);
  });

  it("removes Arc-minted router client key during handleOnboardAuthRemove and reports leftovers without blocking local removal", async () => {
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
        meta: withRouterPanelMeta(undefined, { managementKeyVaultItemId: "mgmt-1" }),
      },
      "operator",
    );
    routerRemoveSpy.result = [{ label: "default", message: "the router answered HTTP 500" }];

    const result = await handleOnboardAuthRemove({
      profileId: "cliproxy:default",
      removeDerivedCount: 1,
      stateDir,
      log: log as never,
    });
    expect(result).toEqual({
      ok: true,
      routerClientKeyLeftovers: [{ label: "default", message: "the router answered HTTP 500" }],
    });
    expect(routerRemoveSpy.events).toEqual(["router-remove", "vault-delete"]);
    expect(routerRemoveSpy.calls).toEqual([
      {
        provider: "cliproxy",
        labels: ["default"],
        routerRoot: "http://127.0.0.1:8317",
        managementKeyItemId: "mgmt-1",
      },
    ]);
    expect(profiles()).toEqual(["cliproxy:hand"]);
  });

  // T-1206 review: a removed connection's rotations go with it, even when there is no linked router to clean up.
  it("forgets the connection's key rotations when it is removed with no linked management key", async () => {
    const OLD = "fake-old-router-client-key-0002"; // secret-scan-ok: test fake
    const NEW = "fake-new-router-client-key-0002"; // secret-scan-ok: test fake
    const { currentRouterKeyFor, recordRouterKeyRotation, resetRouterKeyRotationsForTests } =
      await import("../providers/router-key-rotation.js");
    resetRouterKeyRotationsForTests();
    recordRouterKeyRotation({ connectionProfileId: "cliproxy:default", retiredKey: OLD, currentKey: NEW });
    expect(currentRouterKeyFor(OLD)).toBe(NEW);

    const result = await handleOnboardAuthRemove({
      profileId: "cliproxy:default",
      removeDerivedCount: 1,
      stateDir,
      log: log as never,
    });
    expect(result).toMatchObject({ ok: true });
    expect(routerRemoveSpy.calls).toEqual([]);
    expect(currentRouterKeyFor(OLD)).toBeUndefined();
    resetRouterKeyRotationsForTests();
  });
});
