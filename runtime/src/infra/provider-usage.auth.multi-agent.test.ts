import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, resolveApiKeyForProfile } from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { loadAuthProfileStoreForAgent } from "../agents/auth-profiles/store.js";

// Per-agent store opt-out so resolveAuthStorePath and resolveProviderAuths read
// each agent dir inside the temp PLAYER_ONE_STATE_DIR rather than collapsing to
// the host's canonical HOME store.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const mocks = vi.hoisted(() => ({
  resolveProviderUsageAuthWithPlugin: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  readCodexCliCredentialsCached: vi.fn(() => null),
  readMiniMaxCliCredentialsCached: vi.fn(() => null),
}));

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveProviderUsageAuthWithPlugin: mocks.resolveProviderUsageAuthWithPlugin,
  formatProviderAuthProfileApiKeyWithPlugin: async () => undefined,
}));

vi.mock("../agents/cli-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/cli-credentials.js")>()),
  readCodexCliCredentialsCached: mocks.readCodexCliCredentialsCached,
  readMiniMaxCliCredentialsCached: mocks.readMiniMaxCliCredentialsCached,
}));

import { resolveProviderAuths } from "./provider-usage.auth.js";

const pluginsOff = { plugins: { enabled: false } } as never;

async function writeStore(agentDir: string, store: Record<string, unknown>): Promise<string> {
  await fs.mkdir(agentDir, { recursive: true });
  const storePath = path.join(agentDir, "auth-profiles.json");
  await fs.writeFile(storePath, `${JSON.stringify({ version: 1, ...store }, null, 2)}\n`, "utf8");
  return storePath;
}

describe("resolveProviderAuths across per-agent auth stores", () => {
  let root: string;
  let savedSingleStore: string | undefined;
  let savedStateDir: string | undefined;
  let savedAgentDir: string | undefined;

  beforeEach(async () => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    savedAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "provider-usage-multi-agent-"));
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_STATE_DIR = root;
    delete process.env.PLAYER_ONE_AGENT_DIR;
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    mocks.resolveProviderUsageAuthWithPlugin.mockReset();
    mocks.resolveProviderUsageAuthWithPlugin.mockResolvedValue(null);
    mocks.readCodexCliCredentialsCached.mockClear();
    mocks.readMiniMaxCliCredentialsCached.mockClear();
  });

  afterEach(async () => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    if (savedAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = savedAgentDir;
    }
    recheckAuthSingleStoreEnabled();
    await fs.rm(root, { recursive: true, force: true });
  });

  function testEnv(): NodeJS.ProcessEnv {
    return {
      HOME: root,
      PLAYER_ONE_STATE_DIR: root,
      PLAYER_ONE_AUTH_SINGLE_STORE: "0",
    };
  }

  it("reads OAuth/token accounts across both the default agent dir and non-default agent dirs", async () => {
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-main" },
      },
      accounts: {
        "anthropic:default": { email: "main@example.com", planLabel: "Claude Max" },
      },
    });
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:helper": { type: "token", provider: "anthropic", token: "tkn-helper" },
        "openai-codex:helper": { type: "token", provider: "openai-codex", token: "tkn-codex-helper" }, // secret-scan-ok: inert fixture
      },
      accounts: {
        "anthropic:helper": { email: "helper@example.com", planLabel: "Claude Pro" },
      },
    });

    const auths = await resolveProviderAuths({
      providers: ["anthropic", "openai-codex"],
      config: pluginsOff,
      env: testEnv(),
    });

    const byId = Object.fromEntries(auths.map((a) => [a.profileId, a]));
    expect(auths).toHaveLength(3);
    expect(byId["anthropic:default"]).toMatchObject({
      provider: "anthropic",
      token: "tkn-main",
      account: { email: "main@example.com" },
    });
    expect(byId["anthropic:helper"]).toMatchObject({
      provider: "anthropic",
      token: "tkn-helper",
      account: { email: "helper@example.com" },
    });
    expect(byId["openai-codex:helper"]).toMatchObject({
      provider: "openai-codex",
      token: "tkn-codex-helper", // secret-scan-ok: inert fixture
    });
  });

  it("never adopts main's newer OAuth credential into a secondary store and leaves a colliding secondary file byte-identical", async () => {
    const mainDir = path.join(root, "agents", "main", "agent");
    const helperDir = path.join(root, "agents", "helper", "agent");
    const futureExpiry = Date.now() + 3_600_000;
    const pastExpiry = Date.now() - 60_000;

    await writeStore(mainDir, {
      profiles: {
        "anthropic:shared": {
          type: "oauth",
          provider: "anthropic",
          access: "main-newer-access", // secret-scan-ok: inert fixture
          refresh: "main-newer-refresh", // secret-scan-ok: inert fixture
          expires: futureExpiry,
        },
      },
    });
    const helperStorePath = await writeStore(helperDir, {
      profiles: {
        "anthropic:shared": {
          type: "oauth",
          provider: "anthropic",
          access: "helper-older-access", // secret-scan-ok: inert fixture
          refresh: "helper-older-refresh", // secret-scan-ok: inert fixture
          expires: pastExpiry,
        },
      },
    });
    const beforeHelper = await fs.readFile(helperStorePath);

    // 1. Usage enumeration across dirs sees main's copy and leaves helper's file untouched.
    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
      env: testEnv(),
    });
    expect(auths).toHaveLength(1);
    expect(auths[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:shared",
      token: "main-newer-access", // secret-scan-ok: inert fixture
    });
    expect((await fs.readFile(helperStorePath)).equals(beforeHelper)).toBe(true);

    // 2. Direct read-only resolution against helperDir must neither adopt main's
    // newer copy nor refresh helper's expired chain; helper's file stays byte-identical.
    const helperStore = loadAuthProfileStoreForAgent(helperDir, {
      readOnly: true,
      allowKeychainPrompt: false,
      mode: "canonical-no-external-sync",
    });
    const direct = await resolveApiKeyForProfile({
      cfg: undefined,
      store: helperStore,
      profileId: "anthropic:shared",
      agentDir: helperDir,
      readOnly: true,
    });
    expect(direct).toBeNull();
    expect((await fs.readFile(helperStorePath)).equals(beforeHelper)).toBe(true);
  });

  it("reports 'Needs refresh' for an expired OAuth credential in a secondary dir without refreshing or mutating the file", async () => {
    const mainDir = path.join(root, "agents", "main", "agent");
    const helperDir = path.join(root, "agents", "helper", "agent");
    const futureExpiry = Date.now() + 3_600_000;
    const pastExpiry = Date.now() - 60_000;

    await writeStore(mainDir, {
      profiles: {
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          access: "main-live-access", // secret-scan-ok: inert fixture
          refresh: "main-live-refresh", // secret-scan-ok: inert fixture
          expires: futureExpiry,
        },
      },
    });
    const helperStorePath = await writeStore(helperDir, {
      profiles: {
        "anthropic:helper-live": {
          type: "oauth",
          provider: "anthropic",
          access: "helper-live-access", // secret-scan-ok: inert fixture
          refresh: "helper-live-refresh", // secret-scan-ok: inert fixture
          expires: futureExpiry,
        },
        "anthropic:helper-expired": {
          type: "oauth",
          provider: "anthropic",
          access: "helper-expired-access", // secret-scan-ok: inert fixture
          refresh: "helper-expired-refresh", // secret-scan-ok: inert fixture
          expires: pastExpiry,
        },
      },
    });
    const beforeHelper = await fs.readFile(helperStorePath);

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
      env: testEnv(),
    });

    const byId = Object.fromEntries(auths.map((a) => [a.profileId, a]));
    expect(auths).toHaveLength(3);
    expect(byId["anthropic:default"]?.token).toBe("main-live-access");
    expect(byId["anthropic:helper-live"]?.token).toBe("helper-live-access");
    expect(byId["anthropic:helper-expired"]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:helper-expired",
      token: "",
      credentialType: "oauth",
      resolutionIssue: expect.objectContaining({
        title: "Needs refresh",
        detail: "Needs refresh",
        action: "retry",
      }),
    });
    expect((await fs.readFile(helperStorePath)).equals(beforeHelper)).toBe(true);
  });

  it("keeps first-seen wins on colliding profileId without mixing a secondary dir's copy", async () => {
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "anthropic:shared": { type: "token", provider: "anthropic", token: "tkn-primary" },
        "anthropic:broken-in-main": {
          type: "oauth",
          provider: "anthropic",
          access: "",
          refresh: "",
          expires: Date.now() - 60_000,
        },
      },
    });
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:shared": { type: "token", provider: "anthropic", token: "tkn-secondary" }, // secret-scan-ok: inert fixture
        "anthropic:broken-in-main": { type: "token", provider: "anthropic", token: "tkn-live-in-helper" }, // secret-scan-ok: inert fixture
      },
    });

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
      env: testEnv(),
    });

    const byId = Object.fromEntries(auths.map((a) => [a.profileId, a]));
    expect(auths).toHaveLength(2);
    expect(byId["anthropic:shared"]?.token).toBe("tkn-primary");
    expect(byId["anthropic:broken-in-main"]?.token).toBe("");
  });

  it("finds a pure API-key provider stored only in secondary agent dirs, one read per key (B-5b)", async () => {
    mocks.resolveProviderUsageAuthWithPlugin.mockImplementation(async (raw: unknown) => {
      const ctx = (
        raw as {
          context: {
            resolveApiKeyFromConfigAndStore: (options?: { providerIds?: string[] }) => string | undefined;
          };
        }
      ).context;
      const token = ctx.resolveApiKeyFromConfigAndStore({ providerIds: ["zai", "z-ai"] }); // secret-scan-ok: resolver call, no literal
      return token ? { token } : null;
    });
    await writeStore(path.join(root, "agents", "helper-a", "agent"), {
      profiles: {
        "zai:helper-a": { type: "api_key", provider: "zai", key: "zai-key-a" },
      },
    });
    await writeStore(path.join(root, "agents", "helper-b", "agent"), {
      profiles: {
        "zai:helper-b": { type: "api_key", provider: "zai", key: "zai-key-b" },
      },
    });

    const auths = await resolveProviderAuths({
      providers: ["zai"],
      config: pluginsOff,
      env: testEnv(),
    });

    const read = auths
      .map((auth) => [auth.provider, auth.profileId ?? "", auth.token])
      .toSorted((a, b) => a[1].localeCompare(b[1]));
    expect(read).toEqual([
      ["zai", "zai:helper-a", "zai-key-a"],
      ["zai", "zai:helper-b", "zai-key-b"],
    ]);
  });

  it("reads each stored key of an api-key provider once across agent dirs, first-seen wins on a shared id (B-5b)", async () => {
    mocks.resolveProviderUsageAuthWithPlugin.mockImplementation(async (raw: unknown) => {
      const ctx = (
        raw as {
          context: {
            resolveApiKeyFromConfigAndStore: (options?: { providerIds?: string[] }) => string | undefined;
          };
        }
      ).context;
      const token = ctx.resolveApiKeyFromConfigAndStore({ providerIds: ["zai", "z-ai"] }); // secret-scan-ok: resolver call, no literal
      return token ? { token } : null;
    });
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "zai:shared": { type: "api_key", provider: "zai", key: "zai-key-main" }, // secret-scan-ok: inert fixture
      },
    });
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "zai:shared": { type: "api_key", provider: "zai", key: "zai-key-helper-copy" }, // secret-scan-ok: inert fixture
        "zai:helper": { type: "api_key", provider: "zai", key: "zai-key-helper" }, // secret-scan-ok: inert fixture
      },
    });

    // Manifests on: zai declares authMode "api-key", so this is the per-key branch.
    const auths = await resolveProviderAuths({ providers: ["zai"], config: {} as never, env: testEnv() });

    expect(auths.map((auth) => [auth.profileId, auth.token, auth.credentialType])).toEqual([
      ["zai:shared", "zai-key-main", "api_key"],
      ["zai:helper", "zai-key-helper", "api_key"],
    ]);
    // The shared id is read once: the helper dir's copy of it never reaches the plugin.
    expect(mocks.resolveProviderUsageAuthWithPlugin).toHaveBeenCalledTimes(2);
  });

  it("keeps explicit agentDir scoped to that agent only", async () => {
    const mainDir = path.join(root, "agents", "main", "agent");
    await writeStore(mainDir, {
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-main" },
      },
    });
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:helper": { type: "token", provider: "anthropic", token: "tkn-helper" },
      },
    });

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      agentDir: mainDir,
      config: pluginsOff,
      env: testEnv(),
    });

    expect(auths.map((a) => a.profileId)).toEqual(["anthropic:default"]);
  });

  it("uses no-external-sync on secondary dirs without dropping default-store behavior and tolerates a corrupt secondary store", async () => {
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-main" },
      },
    });
    const corruptDir = path.join(root, "agents", "corrupt", "agent");
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(path.join(corruptDir, "auth-profiles.json"), "{not-valid-json", "utf8");
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:helper": { type: "token", provider: "anthropic", token: "tkn-helper" },
      },
    });

    const auths = await resolveProviderAuths({
      providers: ["anthropic"],
      config: pluginsOff,
      env: testEnv(),
    });

    expect(auths.map((a) => a.profileId).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "anthropic:default",
      "anthropic:helper",
    ]);
    // Primary/default store keeps its existing default mode (1 sync check at most);
    // secondary dirs (corrupt + helper) run in canonical-no-external-sync and add 0 calls.
    expect(mocks.readCodexCliCredentialsCached.mock.calls.length).toBeLessThanOrEqual(1);
    expect(mocks.readMiniMaxCliCredentialsCached.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
