/**
 * `providers.delete` for a linked CLIProxyAPI router removes Arc-minted client keys from the router BEFORE deleting
 * the Vault item, and still completes local disconnect + reports `routerClientKeyLeftovers` on router failure
 * (T-ca59d142d96f, Step 6).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { withRouterPanelMeta } from "../router-panel/config.js";

const events = vi.hoisted(() => ({ log: [] as string[] }));
const routerCleanup = vi.hoisted(() => ({
  removeOnDisconnect: vi.fn(async (_params: unknown) => {
    events.log.push("router-remove");
    return [] as Array<{ label: string; message: string }>;
  }),
}));

vi.mock("./disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./disconnect-references.js")>()),
  disconnectGate: vi.fn(async () => ({ go: true })),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: vi.fn(async () => ({
    status: "updated" as const,
    removedProfiles: ["cliproxy:default", "cliproxy:a1"],
    derivedProfiles: ["cliproxy:a1"],
  })),
}));
vi.mock("../router-panel/client-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../router-panel/client-key.js")>()),
  removeRouterMintedClientKeysOnDisconnect: (params: unknown) => routerCleanup.removeOnDisconnect(params),
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => {
    events.log.push("vault-delete");
    return ["minted-1"];
  }),
}));

const { providersHandlers } = await import("./providers.js");

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: "player-one-control-ui" },
  },
};

function callDelete(id: string) {
  const respond = vi.fn();
  return {
    respond,
    run: () =>
      providersHandlers["providers.delete"]({
        params: { id },
        respond: respond as never,
        context: {} as never,
        client: OPERATOR_CLIENT as never,
        req: { type: "req", id: "req-1", method: "providers.delete" },
        isWebchatConnect: () => false,
      }),
  };
}

describe("providers.delete cleans up Arc-minted router client keys", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-router-disconnect-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    events.log = [];
    routerCleanup.removeOnDisconnect.mockReset().mockImplementation(async () => {
      events.log.push("router-remove");
      return [];
    });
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
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("removes the minted key from the router BEFORE deleting the Vault item and dropping the row", async () => {
    const req = callDelete("cliproxy");
    await req.run();

    expect(routerCleanup.removeOnDisconnect).toHaveBeenCalledWith({
      provider: "cliproxy",
      labels: ["default"],
      routerRoot: "http://127.0.0.1:8317",
      managementKeyItemId: "mgmt-1",
    });
    expect(events.log).toEqual(["router-remove", "vault-delete"]);
    expect(getProvider("cliproxy")).toBeUndefined();
    const call = req.respond.mock.calls[0];
    expect(call?.[0]).toBe(true);
    expect(call?.[1]).toMatchObject({ ok: true, removedVaultItems: ["minted-1"] });
    expect((call?.[1] as Record<string, unknown> | undefined)?.routerClientKeyLeftovers).toBeUndefined();
  });

  it("still disconnects locally and deletes Vault items when router removal fails, reporting leftovers", async () => {
    routerCleanup.removeOnDisconnect.mockImplementationOnce(async () => {
      events.log.push("router-remove-failed");
      return [{ label: "default", message: "the router refused the management key (HTTP 401)" }];
    });

    const req = callDelete("cliproxy");
    await req.run();

    expect(events.log).toEqual(["router-remove-failed", "vault-delete"]);
    expect(getProvider("cliproxy")).toBeUndefined();
    const call = req.respond.mock.calls[0];
    expect(call?.[0]).toBe(true);
    expect(call?.[1]).toMatchObject({
      ok: true,
      removedVaultItems: ["minted-1"],
      routerClientKeyLeftovers: [{ label: "default", message: "the router refused the management key (HTTP 401)" }],
    });
  });

  // T-1206 review: a removed connection's rotations go with it, also when no management key is linked.
  it("forgets the connection's key rotations itself, not only through the router clean-up", async () => {
    const OLD = "fake-old-router-client-key-0003"; // secret-scan-ok: test fake
    const NEW = "fake-new-router-client-key-0003"; // secret-scan-ok: test fake
    const { currentRouterKeyFor, recordRouterKeyRotation, resetRouterKeyRotationsForTests } =
      await import("../../agents/providers/router-key-rotation.js");
    resetRouterKeyRotationsForTests();
    recordRouterKeyRotation({ connectionProfileId: "cliproxy:default", retiredKey: OLD, currentKey: NEW });
    expect(currentRouterKeyFor(OLD)).toBe(NEW);

    await callDelete("cliproxy").run();

    // The router clean-up is a mock here, so the forget comes from providers.delete itself, not from it.
    expect(currentRouterKeyFor(OLD)).toBeUndefined();
    resetRouterKeyRotationsForTests();
  });
});
