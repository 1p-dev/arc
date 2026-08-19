// The auth single-store auto-detects ON from the dev box's real
// ~/.openclaw auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((store: AuthProfileStore) => {
    store.profiles["qwen-portal:default"] = {
      type: "oauth",
      provider: "qwen-portal",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    };
    return true;
  }),
}));

vi.mock("./auth-profiles/external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials,
}));

const { loadAuthProfileStore, loadAuthProfileStoreForRuntime } = await import("./auth-profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots, updateAuthProfileStoreWithLock } =
  await import("./auth-profiles/store.js");

describe("auth profiles read-only external CLI sync", () => {
  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    vi.clearAllMocks();
  });

  it("syncs external CLI credentials in-memory without writing auth-profiles.json in read-only mode", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-auth-readonly-sync-"));
    try {
      const authPath = path.join(agentDir, "auth-profiles.json");
      const baseline: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: {
          "openai:default": {
            type: "api_key",
            provider: "openai",
            key: "sk-test",
          },
        },
      };
      fs.writeFileSync(authPath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");

      const loaded = loadAuthProfileStoreForRuntime(agentDir, { readOnly: true });

      expect(mocks.syncExternalCliCredentials).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ log: false }),
      );
      expect(loaded.profiles["qwen-portal:default"]).toMatchObject({
        type: "oauth",
        provider: "qwen-portal",
      });

      const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
      expect(persisted.profiles["qwen-portal:default"]).toBeUndefined();
      expect(persisted.profiles["openai:default"]).toMatchObject({
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      });
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("keeps the main-store load API write-free while exposing CLI credentials in memory", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-auth-main-load-"));
    const previousAgentDir = process.env.OPENCLAW_AGENT_DIR;
    const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.OPENCLAW_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const authPath = path.join(agentDir, "auth-profiles.json");
      const baseline: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: {
          "openai:default": {
            type: "api_key",
            provider: "openai",
            key: "sk-test",
          },
        },
      };
      const baselineText = `${JSON.stringify(baseline, null, 2)}\n`;
      fs.writeFileSync(authPath, baselineText, "utf8");

      const loaded = loadAuthProfileStore();

      expect(loaded.profiles["qwen-portal:default"]).toBeDefined();
      expect(fs.readFileSync(authPath, "utf8")).toBe(baselineText);
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.OPENCLAW_AGENT_DIR;
      } else {
        process.env.OPENCLAW_AGENT_DIR = previousAgentDir;
      }
      if (previousPiAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
      }
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("keeps an ordinary load write-free and persists the CLI sync only inside a locked mutation", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-auth-sync-lock-"));
    try {
      const authPath = path.join(agentDir, "auth-profiles.json");
      const baseline: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: {
          "openai:default": {
            type: "api_key",
            provider: "openai",
            key: "sk-test",
          },
        },
      };
      const baselineText = `${JSON.stringify(baseline, null, 2)}\n`;
      fs.writeFileSync(authPath, baselineText, "utf8");

      const loaded = loadAuthProfileStoreForRuntime(agentDir);

      expect(loaded.profiles["qwen-portal:default"]).toBeDefined();
      expect(fs.readFileSync(authPath, "utf8")).toBe(baselineText);

      const persisted = await updateAuthProfileStoreWithLock({
        agentDir,
        updater: () => false,
      });

      expect(persisted?.profiles["qwen-portal:default"]).toBeDefined();
      expect(
        (JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore).profiles[
          "qwen-portal:default"
        ],
      ).toBeDefined();
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
