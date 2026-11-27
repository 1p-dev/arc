import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";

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
}));

vi.mock("../agents/cli-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/cli-credentials.js")>()),
  readCodexCliCredentialsCached: mocks.readCodexCliCredentialsCached,
  readMiniMaxCliCredentialsCached: mocks.readMiniMaxCliCredentialsCached,
}));

import { resolveProviderAuths } from "./provider-usage.auth.js";

const pluginsOff = { plugins: { enabled: false } } as never;

async function writeStore(agentDir: string, store: Record<string, unknown>): Promise<void> {
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    `${JSON.stringify({ version: 1, ...store }, null, 2)}\n`,
    "utf8",
  );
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

  it("deduplicates the same profileId across agent dirs and prefers a live token over a dead copy", async () => {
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
    expect(byId["anthropic:broken-in-main"]?.token).toBe("tkn-live-in-helper");
  });

  it("finds a pure API-key provider stored only in a secondary agent dir and keeps at most one unscoped entry", async () => {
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

    expect(auths).toHaveLength(1);
    expect(auths[0]).toMatchObject({
      provider: "zai",
      token: expect.stringMatching(/^zai-key-[ab]$/), // secret-scan-ok: inert fixture
    });
    expect(auths[0]?.profileId).toBeUndefined();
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

  it("skips external CLI sync so no keychain prompt can fire and tolerates a corrupt secondary store", async () => {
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
    expect(mocks.readCodexCliCredentialsCached).not.toHaveBeenCalled();
    expect(mocks.readMiniMaxCliCredentialsCached).not.toHaveBeenCalled();
  });
});
