/**
 * A chat whose picked model has no account left on in Arc that it may use moves once to the default. The move never
 * lands on an account that is only when picked, the picked model's own provider included. While one is left on, the pick
 * stays. The route and the verdict are the real ones.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { setProviderExtensionInstalledStateResolver } from "../canon/provider-extension-installed.js";
import type { SessionEntry } from "../config/sessions/types.js";

const held = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as unknown }));
const loadModelCatalog = vi.hoisted(() => vi.fn());
vi.mock("../agents/model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => held.store,
}));

const { clearRuntimeAuthProfileStoreSnapshots } = await import("../agents/auth-profiles/store.js");
const { setProvidersDbPathForTests } = await import("../agents/providers/store.js");
const { flushRouterCaches, primeRouterCatalog } = await import("../agents/routing/router.js");
const { writeAccountPool } = await import("../agents/routing/pools-store.js");
const { setRoutingDbPathForTests, writeRoutingTable } = await import("../agents/routing/store.js");
const { reconcileSessionModelPinDetailed } = await import("./reconcile-model-pin.js");
const { credentialExtensionState } = await import("../agents/auth-profiles/extension-ready.js");
const { registerVirtualAccountAdapter, clearVirtualAccountAdaptersForTests } =
  await import("../agents/providers/virtual-account-adapter.js");
const { createCliProxyVirtualAccountAdapter } =
  await import("../../extensions/cliproxy/src/virtual-account-adapter.js");

const PICKED = "vendor-a:picked";
const ONLY_WHEN_PICKED = "vendor-a:key";
const ON_FOR_CHAT = "vendor-b:key";
const row = (provider: string, id: string) => ({
  provider,
  id,
  contextWindow: 200_000,
  input: ["text"],
  recommended: true,
});

const routerCopy = (prefix: string, paused = false) => ({
  type: "api_key" as const,
  provider: "vendor-a",
  key: "test-router", // secret-scan-ok: inert fixture
  servedModels: ["model-a"],
  servedKinds: ["chat" as const],
  ...(paused ? { display: { status: "disabled_upstream" as const } } : {}),
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [PICKED]: { type: "api_key", provider: "vendor-a", key: "test-picked" }, // secret-scan-ok: inert fixture
      // It serves the default's model, and not the picked one: no account is left on for that.
      [ONLY_WHEN_PICKED]: { ...routerCopy("kept"), servedModels: ["model-default"] },
      [ON_FOR_CHAT]: { type: "api_key", provider: "vendor-b", key: "test-on" }, // secret-scan-ok: inert fixture
    },
    accountPlace: { [PICKED]: "not_routable", [ONLY_WHEN_PICKED]: "not_routable", [ON_FOR_CHAT]: "routable" },
    arcUse: { [PICKED]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
  };
}

describe("the move to the default from a model whose picked account is off in Arc", () => {
  let dir = "";

  beforeEach(async () => {
    setProviderExtensionInstalledStateResolver(() => "installed");
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "repin-only-when-picked-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    held.store = store();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    loadModelCatalog.mockResolvedValue([
      row("vendor-a", "model-a"),
      row("vendor-a", "model-default"),
      row("vendor-b", "model-b"),
    ]);
    await primeRouterCatalog({});
  });

  afterEach(() => {
    setProviderExtensionInstalledStateResolver(undefined);
    clearVirtualAccountAdaptersForTests();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function move(models: string[]) {
    writeRoutingTable({ default: { models } });
    flushRouterCaches();
    const entry = {
      sessionId: "s1",
      updatedAt: 1,
      providerOverride: "vendor-a",
      modelOverride: `model-a@${PICKED}`,
    } as SessionEntry;
    const result = reconcileSessionModelPinDetailed({ entry, cfg: {} });
    return {
      repinned: result.repinned,
      model: `${entry.providerOverride}/${entry.modelOverride}`,
    };
  }

  it.each([
    ["another model of the same provider", "vendor-a/model-default"],
    ["the same model", "vendor-a/model-a"],
    [
      "a model of the same provider on the account that is only when picked",
      `vendor-a/model-default@${ONLY_WHEN_PICKED}`,
    ],
  ])("passes over a default that leads with %s", (_name, first) => {
    expect(move([first, "vendor-b/model-b"])).toEqual({
      repinned: true,
      model: "vendor-b/model-b",
    });
  });

  describe("with a picked router account, saved as the model picker saves it", () => {
    const VIA = "vendor-a:via:cliproxy:a1";
    const SIBLING = "vendor-a:via:cliproxy:a2";
    const OFF = { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" };

    function settle(params: { off?: string[]; paused?: boolean; sibling?: boolean; direct?: boolean; pool?: boolean }) {
      held.store = {
        version: 1,
        profiles: {
          [VIA]: routerCopy("a1", params.paused),
          ...(params.sibling ? { [SIBLING]: routerCopy("a2") } : {}),
          ...(params.direct || params.pool
            ? { [ONLY_WHEN_PICKED]: { type: "api_key", provider: "vendor-a", key: "test-kept" } } // secret-scan-ok
            : {}),
          [ON_FOR_CHAT]: store().profiles[ON_FOR_CHAT],
        },
        accountPlace: { [SIBLING]: "not_routable", [ONLY_WHEN_PICKED]: "not_routable" },
        arcUse: Object.fromEntries((params.off ?? []).map((id) => [id, OFF])),
      };
      clearRuntimeAuthProfileStoreSnapshots();
      if (params.pool) {
        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [VIA, ONLY_WHEN_PICKED, ON_FOR_CHAT],
          strategy: { kind: "inherit" },
        });
      }
      writeRoutingTable({ default: { models: ["vendor-b/model-b"] } });
      flushRouterCaches();
      const entry = {
        sessionId: "s1",
        updatedAt: 1,
        providerOverride: "vendor-a",
        modelOverride: "model-a",
        authProfileOverride: VIA,
        authProfileOverrideSource: "user",
      } as SessionEntry;
      // The router's extension is there, so nothing but the account itself decides.
      expect(credentialExtensionState((held.store as AuthProfileStore).profiles[VIA])).toBe("installed");
      const { repinned } = reconcileSessionModelPinDetailed({ entry, cfg: {} });
      return {
        repinned,
        model: `${entry.providerOverride}/${entry.modelOverride}`,
        account: entry.authProfileOverride,
      };
    }

    const kept = { repinned: false, model: "vendor-a/model-a", account: VIA };

    it("keeps the pick while a sibling that is only when picked is left on", () => {
      expect(settle({ off: [VIA], sibling: true })).toEqual(kept);
    });

    it("keeps the pick while another account of the provider is left on, with no pool", () => {
      expect(settle({ off: [VIA], direct: true })).toEqual(kept);
    });

    it("keeps the pick while another account of its pool is left on", () => {
      expect(settle({ off: [VIA], pool: true })).toEqual(kept);
    });

    it.each([
      ["with a sibling", { sibling: true }],
      ["with no sibling", {}],
      ["in a pool", { pool: true }],
    ])("keeps the pick of an account paused in its router: %s", (_name, where) => {
      expect(settle({ paused: true, ...where })).toEqual(kept);
    });

    it("moves once to the default when no account is left on", () => {
      expect(settle({ off: [VIA, SIBLING], sibling: true })).toMatchObject({
        repinned: true,
        model: "vendor-b/model-b",
      });
    });
  });

  it("leaves the account the default names once that one is only when picked, and keeps the model", () => {
    const named = "vendor-b:named";
    const withNamed = (place: "routable" | "not_routable") => {
      const base = store();
      held.store = {
        ...base,
        profiles: { ...base.profiles, [named]: { type: "api_key", provider: "vendor-b", key: "test-named" } }, // secret-scan-ok
        accountPlace: { ...base.accountPlace, [named]: place },
      };
      clearRuntimeAuthProfileStoreSnapshots();
      flushRouterCaches();
    };
    withNamed("routable");
    writeRoutingTable({ default: { models: [`vendor-b/model-b@${named}`] } });
    flushRouterCaches();
    const entry = {
      sessionId: "s1",
      updatedAt: 1,
      providerOverride: "vendor-a",
      modelOverride: `model-a@${PICKED}`,
    } as SessionEntry;
    expect(reconcileSessionModelPinDetailed({ entry, cfg: {} }).repinned).toBe(true);
    expect(entry).toMatchObject({ modelOverride: `model-b@${named}`, modelAccountByArc: true });

    reconcileSessionModelPinDetailed({ entry, cfg: {} });
    expect(entry.modelOverride).toBe(`model-b@${named}`);

    withNamed("not_routable");
    reconcileSessionModelPinDetailed({ entry, cfg: {} });
    expect(entry).toMatchObject({ providerOverride: "vendor-b", modelOverride: "model-b" });
    expect(entry.modelAccountByArc).toBeUndefined();
  });

  it("doesn't move the chat when the default has nothing else", () => {
    expect(move(["vendor-a/model-default"])).toEqual({
      repinned: false,
      model: `vendor-a/model-a@${PICKED}`,
    });
  });
});
