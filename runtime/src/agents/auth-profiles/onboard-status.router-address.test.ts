/**
 * A router saved without its address (F4, router plan B4): onboard.status marks a user-address provider's rows
 * `needsAddress` when its providers.db row holds no base_url, and carries the address (scheme, host and path only)
 * when it holds one, so Accounts says "Needs address" instead of looking connected, and the account's window shows
 * the address it uses.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { clearRouterManagementViews, setRouterManagementView } from "../providers/router-management-view.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { checkOnboardStatus, displayableRouterAddress } from "./onboard-status.js";

const ROUTER_PROFILE = "cliproxy:providers-1p-dev";
const CUSTOM_PROFILE = "m5:default";
const ROUTER_KEY = "inert-router-client-key"; // secret-scan-ok: inert fixture
const CUSTOM_KEY = "inert-custom-endpoint-key"; // secret-scan-ok: inert fixture

describe("onboard.status: a router's address", () => {
  let tmpDir: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-router-address-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    const authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
          [CUSTOM_PROFILE]: { type: "api_key", provider: "m5", key: CUSTOM_KEY },
        },
      }),
      "utf-8",
    );
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const rowOf = (id: string) => checkOnboardStatus(stateDir).providers.find((row) => row.id === id);

  it("marks the router's account needsAddress while its row holds no address, and nothing else", () => {
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: true }, "seed");
    upsertProvider({ id: "m5", type: "openai_compat", enabled: true, discovery: true }, "seed");
    const router = rowOf(ROUTER_PROFILE);
    expect(router?.needsAddress).toBe(true);
    expect(router).not.toHaveProperty("baseUrl");
    // A custom endpoint is not a user-address router: no mark, whatever its row holds.
    expect(rowOf(CUSTOM_PROFILE)).not.toHaveProperty("needsAddress");
  });

  it("carries the address, host and path only, once the row holds one", () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://ops:hunter2@router.example.com:8317/team/v1/?token=abc#frag", // secret-scan-ok: inert fixture
        enabled: true,
        discovery: true,
      },
      "seed",
    );
    const router = rowOf(ROUTER_PROFILE);
    expect(router).not.toHaveProperty("needsAddress");
    expect(router?.baseUrl).toBe("https://router.example.com:8317/team/v1");
    expect(JSON.stringify(router)).not.toMatch(/hunter2|token=abc|frag/);
  });

  it("says when the router has its management key linked, and never the key's Vault id", () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://router.example.com/v1",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: "linked-item-42" } },
      },
      "seed",
    );
    const router = rowOf(ROUTER_PROFILE);
    expect(router?.routerKeyLinked).toBe(true);
    expect(JSON.stringify(router)).not.toContain("linked-item-42");

    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://router.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    expect(rowOf(ROUTER_PROFILE)).not.toHaveProperty("routerKeyLinked");
  });

  // Old F8 (router plan B-6): a second CLIProxyAPI connection under its own id is a router by its stored type, so
  // its window gets the router's controls; its address facts stay with the connect card's own provider.
  it("marks a router's accounts, a named instance's by its stored type, and nothing else", () => {
    const authFile = path.join(resolvePlayerOneCanonicalAuthDir(), "auth-profiles.json");
    const store = JSON.parse(fs.readFileSync(authFile, "utf-8")) as { profiles: Record<string, unknown> };
    store.profiles["cliproxy-2:default"] = { type: "api_key", provider: "cliproxy-2", key: ROUTER_KEY };
    fs.writeFileSync(authFile, JSON.stringify(store), "utf-8");
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://a.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    upsertProvider({ id: "cliproxy-2", type: "cliproxy", enabled: true, discovery: true }, "seed");
    upsertProvider({ id: "m5", type: "openai_compat", enabled: true, discovery: true }, "seed");
    expect(rowOf(ROUTER_PROFILE)?.routerType).toBe("cliproxy");
    const named = rowOf("cliproxy-2:default");
    expect(named?.routerType).toBe("cliproxy");
    expect(named).not.toHaveProperty("needsAddress");
    expect(rowOf(CUSTOM_PROFILE)).not.toHaveProperty("routerType");
  });

  // Full-integration S6: an account derived from one behind a router carries the router's own facts for it.
  it("gives a derived account the router's label, type, plan and switch-off, and only the prefix once unlisted", () => {
    const authFile = path.join(resolvePlayerOneCanonicalAuthDir(), "auth-profiles.json");
    const store = JSON.parse(fs.readFileSync(authFile, "utf-8")) as { profiles: Record<string, unknown> };
    const derived = (prefix: string) => ({
      type: "api_key",
      provider: "cliproxy",
      key: ROUTER_KEY,
      metadata: { routerDerivedFrom: ROUTER_PROFILE, routerPrefix: prefix },
    });
    store.profiles["cliproxy:a1"] = derived("a1");
    store.profiles["cliproxy:a2"] = derived("a2");
    // A marker naming no stored connection doesn't make a router account (S6, review P3-5).
    store.profiles["cliproxy:a3"] = {
      ...derived("a3"),
      metadata: { routerDerivedFrom: "cliproxy:gone", routerPrefix: "a3" },
    };
    fs.writeFileSync(authFile, JSON.stringify(store), "utf-8");
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://a.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    const account = (ref: string, prefix: string, extra: Record<string, unknown> = {}) => ({
      ref,
      type: "claude",
      signIn: true,
      label: `label-${prefix}`,
      plan: "max",
      disabled: false,
      unavailable: false,
      requiresSignIn: false,
      quotaBlocked: false,
      cooldowns: [],
      models: [{ id: "claude-opus-5-5" }],
      prefix,
      ...extra,
    });
    setRouterManagementView("cliproxy", {
      observedAt: 1,
      accounts: [
        account("8640a1b2c3d4e5f6", "a1", {
          disabled: true,
          requiresSignIn: true,
          quotaBlocked: true,
          unavailable: true,
          nextRetryAt: 1_900_000_000_000,
        }),
      ],
    } as never);
    try {
      const a1 = rowOf("cliproxy:a1");
      expect(a1?.routerAccount).toEqual({
        prefix: "a1",
        ref: "8640a1b2c3d4e5f6",
        type: "claude",
        label: "label-a1",
        plan: "max",
        disabledInRouter: true,
        signInFailed: true,
        quotaBlocked: true,
        unavailable: true,
        retryAt: 1_900_000_000_000,
        from: ROUTER_PROFILE,
      });
      // Derived accounts do not inherit the router's own address, panel type or management-key state.
      expect(a1).not.toHaveProperty("baseUrl");
      expect(a1).not.toHaveProperty("needsAddress");
      expect(a1).not.toHaveProperty("routerKeyLinked");
      expect(a1).not.toHaveProperty("routerType");
      // The router's latest read doesn't list a2 (yet, or any more): only its prefix, and where it comes from.
      expect(rowOf("cliproxy:a2")?.routerAccount).toEqual({
        prefix: "a2",
        from: ROUTER_PROFILE,
      });
      // The connection's own account is not derived and keeps the router's own address and type.
      const own = rowOf(ROUTER_PROFILE);
      expect(own).not.toHaveProperty("routerAccount");
      expect(own?.baseUrl).toBe("https://a.example.com/v1");
      expect(own?.routerType).toBe("cliproxy");
      expect(rowOf("cliproxy:a3")).not.toHaveProperty("routerAccount");
    } finally {
      clearRouterManagementViews();
    }
  });

  it("marks a 0-model carried account disabledInRouter when switched off, or notServing when still active", () => {
    const authFile = path.join(resolvePlayerOneCanonicalAuthDir(), "auth-profiles.json");
    const store = JSON.parse(fs.readFileSync(authFile, "utf-8")) as { profiles: Record<string, unknown> };
    const derived = (prefix: string, ref: string) => ({
      type: "api_key",
      provider: "cliproxy",
      key: ROUTER_KEY,
      metadata: { routerDerivedFrom: ROUTER_PROFILE, routerPrefix: prefix, routerRef: ref },
    });
    store.profiles["cliproxy:a1"] = derived("a1", "8640a1b2c3d4e5f6");
    store.profiles["cliproxy:a2"] = derived("a2", "ca70a1b2c3d4e5f6");
    fs.writeFileSync(authFile, JSON.stringify(store), "utf-8");
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://a.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    setRouterManagementView("cliproxy", {
      observedAt: 1,
      accounts: [
        {
          ref: "8640a1b2c3d4e5f6",
          type: "claude",
          signIn: true,
          label: "label-a1",
          plan: "max",
          disabled: true,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [],
        },
        {
          ref: "ca70a1b2c3d4e5f6",
          type: "antigravity",
          signIn: true,
          label: "label-a2",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [],
        },
      ],
    } as never);
    try {
      const a1 = rowOf("cliproxy:a1")?.routerAccount;
      expect(a1).toMatchObject({
        prefix: "a1",
        ref: "8640a1b2c3d4e5f6",
        type: "claude",
        label: "label-a1",
        plan: "max",
        disabledInRouter: true,
        from: ROUTER_PROFILE,
      });
      expect(a1).not.toHaveProperty("notServing");

      const a2 = rowOf("cliproxy:a2")?.routerAccount;
      expect(a2).toMatchObject({
        prefix: "a2",
        ref: "ca70a1b2c3d4e5f6",
        type: "antigravity",
        label: "label-a2",
        notServing: true,
        from: ROUTER_PROFILE,
      });
      expect(a2).not.toHaveProperty("disabledInRouter");
    } finally {
      clearRouterManagementViews();
    }
  });

  it("inherits flat-rate router billing onto derived sign-ins in onboard.status while keeping keys pay per use and explicit settings winning", () => {
    const authFile = path.join(resolvePlayerOneCanonicalAuthDir(), "auth-profiles.json");
    const store = JSON.parse(fs.readFileSync(authFile, "utf-8")) as {
      profiles: Record<string, unknown>;
      ownerBilling?: Record<string, unknown>;
    };
    const derived = (prefix: string) => ({
      type: "api_key",
      provider: "cliproxy",
      key: ROUTER_KEY,
      metadata: { routerDerivedFrom: ROUTER_PROFILE, routerPrefix: prefix },
    });
    store.profiles["cliproxy:a1"] = derived("a1");
    store.profiles["cliproxy:a2"] = derived("a2");
    store.profiles["cliproxy:a3"] = derived("a3");
    store.ownerBilling = {
      [ROUTER_PROFILE]: { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T22:00:00.000Z" } },
      "cliproxy:a3": { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T22:05:00.000Z" } },
    };
    fs.writeFileSync(authFile, JSON.stringify(store), "utf-8");
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://a.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    const base = {
      disabled: false,
      unavailable: false,
      requiresSignIn: false,
      quotaBlocked: false,
      cooldowns: [],
      models: [{ id: "claude-opus-5-5" }],
    };
    setRouterManagementView("cliproxy", {
      observedAt: 1,
      accounts: [
        { ...base, ref: "ref-a1", type: "claude", signIn: true, label: "label-a1", prefix: "a1" },
        { ...base, ref: "ref-a2", type: "claude", signIn: false, prefix: "a2" },
        { ...base, ref: "ref-a3", type: "codex", signIn: true, label: "label-a3", prefix: "a3" },
      ],
    } as never);
    try {
      const a1 = rowOf("cliproxy:a1");
      expect(a1?.accountKind).toBe("subscription");
      expect(a1?.billing).toBe("in_your_plan");
      expect(a1?.ownerBilling?.default?.mode).toBe("flat_rate");

      const a2 = rowOf("cliproxy:a2");
      expect(a2?.accountKind).toBe("api");
      expect(a2?.billing).toBe("pay_per_use");
      expect(a2?.ownerBilling?.default).toBeUndefined();

      const a3 = rowOf("cliproxy:a3");
      expect(a3?.accountKind).toBe("api");
      expect(a3?.billing).toBe("pay_per_use");
      expect(a3?.ownerBilling?.default?.mode).toBe("pay_per_use");
    } finally {
      clearRouterManagementViews();
    }
  });

  it("says nothing about the address while the providers store has no router row", () => {
    expect(rowOf(ROUTER_PROFILE)).not.toHaveProperty("needsAddress");
    expect(rowOf(ROUTER_PROFILE)).not.toHaveProperty("baseUrl");
  });
});

describe("displayableRouterAddress", () => {
  it("keeps scheme, host, port and path, and drops what else rides in a URL", () => {
    expect(displayableRouterAddress("https://router.example.com")).toBe("https://router.example.com");
    expect(displayableRouterAddress("https://router.example.com/v1/")).toBe("https://router.example.com/v1");
    expect(displayableRouterAddress("http://10.0.0.5:8317/v1")).toBe("http://10.0.0.5:8317/v1");
    expect(displayableRouterAddress("https://u:p@h.example/x?q=1#f")).toBe("https://h.example/x"); // pii-ok: inert
  });

  it("shows a path segment that could be a token as ***, and words and versions as typed", () => {
    expect(displayableRouterAddress("https://router.example.com/team-a/api/v1")).toBe(
      "https://router.example.com/team-a/api/v1",
    );
    expect(displayableRouterAddress("https://router.example.com/sk-live-123/v1")).toBe(
      "https://router.example.com/***/v1",
    );
    expect(displayableRouterAddress("https://router.example.com/v1;token=abc")).toBe("https://router.example.com/***");
    expect(displayableRouterAddress("https://router.example.com/0f3c9a7e5b1d4c2a8e6f/v1")).toBe(
      "https://router.example.com/***/v1",
    );
  });

  it("shows nothing for a value that is not an http(s) address", () => {
    expect(displayableRouterAddress("file:///etc/passwd")).toBeUndefined();
    expect(displayableRouterAddress("javascript:alert(1)")).toBeUndefined();
    expect(displayableRouterAddress("not a url")).toBeUndefined();
  });
});
