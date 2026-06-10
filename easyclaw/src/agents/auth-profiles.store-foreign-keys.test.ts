import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import type { AuthProfileStore, OAuthCredential, ProfileUsageStats } from "./auth-profiles/types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_: AuthProfileStore) => false),
}));

vi.mock("./auth-profiles/external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials,
}));

const { clearRuntimeAuthProfileStoreSnapshots } = await import("./auth-profiles.js");
const { updateAuthProfileStoreWithLock } = await import("./auth-profiles/store.js");
const { upsertAuthProfileWithLock } = await import("./auth-profiles/upsert-with-lock.js");

// Plugin-owned top-level key: the agency-agent plugin stores parsed sign-in
// identities under `accounts` in the same file. The gateway never reads it,
// but every gateway save must carry it through untouched.
const PLUGIN_ACCOUNTS = {
  "anthropic:default": {
    provider: "anthropic",
    profileSource: "oauth",
    email: "user@example.com",
    plan: "max",
  },
};

function seedStore(agentDir: string): void {
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    `${JSON.stringify(
      {
        version: AUTH_STORE_VERSION,
        profiles: {
          "anthropic:default": {
            type: "oauth",
            provider: "anthropic",
            access: "access-1",
            refresh: "refresh-1",
            expires: Date.now() + 60_000,
          },
        },
        accounts: PLUGIN_ACCOUNTS,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function readStoreFile(agentDir: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
  ) as Record<string, unknown>;
}

function withTempAgentDir(run: (agentDir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-auth-foreign-keys-"));
    const previousAgentDir = process.env.OPENCLAW_AGENT_DIR;
    const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.OPENCLAW_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await run(agentDir);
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
  };
}

describe("auth profile store foreign key passthrough", () => {
  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    vi.clearAllMocks();
  });

  it(
    "carries plugin-owned keys through locked usage-stats updates",
    withTempAgentDir(async (agentDir) => {
      seedStore(agentDir);

      const updated = await updateAuthProfileStoreWithLock({
        agentDir,
        updater: (store) => {
          store.usageStats = { "anthropic:default": { lastUsed: 123 } };
          return true;
        },
      });

      expect(updated).not.toBeNull();
      const onDisk = readStoreFile(agentDir);
      expect(onDisk.accounts).toEqual(PLUGIN_ACCOUNTS);
      const usageStats = onDisk.usageStats as Record<string, ProfileUsageStats>;
      expect(usageStats["anthropic:default"]?.lastUsed).toBe(123);
    }),
  );

  it(
    "carries plugin-owned keys through locked profile upserts",
    withTempAgentDir(async (agentDir) => {
      seedStore(agentDir);

      const credential: OAuthCredential = {
        type: "oauth",
        provider: "xai",
        access: "access-2",
        refresh: "refresh-2",
        expires: Date.now() + 60_000,
      };
      const result = await upsertAuthProfileWithLock({
        profileId: "xai:default",
        credential,
        agentDir,
      });

      expect(result).not.toBeNull();
      const onDisk = readStoreFile(agentDir);
      expect(onDisk.accounts).toEqual(PLUGIN_ACCOUNTS);
      const profiles = onDisk.profiles as Record<string, { provider?: string }>;
      expect(profiles["xai:default"]).toMatchObject({ provider: "xai" });
      expect(profiles["anthropic:default"]).toMatchObject({ provider: "anthropic" });
    }),
  );
});
