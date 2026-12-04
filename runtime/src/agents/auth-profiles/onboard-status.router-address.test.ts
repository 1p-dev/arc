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

  it("never inherits router address, panel type or management-key state onto virtual accounts", () => {
    const authFile = path.join(resolvePlayerOneCanonicalAuthDir(), "auth-profiles.json");
    const store = JSON.parse(fs.readFileSync(authFile, "utf-8")) as { profiles: Record<string, unknown> };
    store.profiles["anthropic:via:cliproxy:a1"] = {
      type: "api_key",
      provider: "anthropic",
      key: ROUTER_KEY,
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      display: { email: "claude@example.test", plan: "max" }, // pii-ok: fake
      via: {
        adapter: "cliproxy",
        connectionProfileId: ROUTER_PROFILE,
        prefix: "a1",
        ref: "8640a1b2c3d4e5f6",
        label: "CLIProxyAPI",
      },
    };
    fs.writeFileSync(authFile, JSON.stringify(store), "utf-8");
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://a.example.com/v1",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: "linked-item-42" } },
      },
      "seed",
    );
    const a1 = rowOf("anthropic:via:cliproxy:a1");
    expect(a1?.accountKind).toBe("subscription");
    expect(a1?.billing).toBe("in_your_plan");
    expect(a1?.account).toMatchObject({ email: "claude@example.test", plan: "max" }); // pii-ok: fake
    expect(a1).not.toHaveProperty("baseUrl");
    expect(a1).not.toHaveProperty("needsAddress");
    expect(a1).not.toHaveProperty("routerKeyLinked");
    expect(a1).not.toHaveProperty("routerType");

    const own = rowOf(ROUTER_PROFILE);
    expect(own?.baseUrl).toBe("https://a.example.com/v1");
    expect(own?.routerType).toBe("cliproxy");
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
