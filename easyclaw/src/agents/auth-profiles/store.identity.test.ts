import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../../test-utils/env.js";

const envSnapshot = captureEnv([
  "OPENCLAW_AUTH_SINGLE_STORE",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
]);
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

const { __testing, resolveAuthProfileStoreIdentity, resolveAuthProfileStoreIdentityForProfile } =
  await import("./store.js");

describe("auth profile store identity", () => {
  let tempDir: string;
  let mainAgentDir: string;
  let secondaryAgentDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-store-identity-"));
    mainAgentDir = path.join(tempDir, "agents", "main", "agent");
    secondaryAgentDir = path.join(tempDir, "agents", "secondary", "agent");
    await fs.mkdir(mainAgentDir, { recursive: true });
    await fs.mkdir(secondaryAgentDir, { recursive: true });
    process.env.OPENCLAW_STATE_DIR = tempDir;
    process.env.OPENCLAW_AGENT_DIR = mainAgentDir;
    process.env.PI_CODING_AGENT_DIR = mainAgentDir;
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  afterAll(() => {
    envSnapshot.restore();
  });

  async function writeStore(agentDir: string, profiles: Record<string, unknown>): Promise<void> {
    await fs.writeFile(
      path.join(agentDir, "auth-profiles.json"),
      `${JSON.stringify({ version: 1, profiles })}\n`,
    );
  }

  it("binds an inherited profile to the main store", async () => {
    await writeStore(mainAgentDir, {
      "anthropic:primary": {
        type: "oauth",
        provider: "anthropic",
        access: "main-access",
        refresh: "main-refresh",
        expires: Date.now() + 60_000,
      },
    });
    await writeStore(secondaryAgentDir, {});

    expect(resolveAuthProfileStoreIdentityForProfile(secondaryAgentDir, "anthropic:primary")).toBe(
      resolveAuthProfileStoreIdentity(mainAgentDir),
    );
  });

  it("binds a same-id local override to the local store", async () => {
    await writeStore(mainAgentDir, {
      "anthropic:primary": {
        type: "oauth",
        provider: "anthropic",
        access: "main-access",
        refresh: "main-refresh",
        expires: Date.now() + 60_000,
      },
    });
    await writeStore(secondaryAgentDir, {
      "anthropic:primary": {
        type: "oauth",
        provider: "anthropic",
        access: "local-access",
        refresh: "local-refresh",
        expires: Date.now() + 60_000,
      },
    });

    expect(resolveAuthProfileStoreIdentityForProfile(secondaryAgentDir, "anthropic:primary")).toBe(
      resolveAuthProfileStoreIdentity(secondaryAgentDir),
    );
  });

  it("fails closed to the local store when local override state is unreadable", async () => {
    await writeStore(mainAgentDir, {
      "anthropic:primary": {
        type: "oauth",
        provider: "anthropic",
        access: "main-access",
        refresh: "main-refresh",
        expires: Date.now() + 60_000,
      },
    });
    await fs.writeFile(path.join(secondaryAgentDir, "auth-profiles.json"), "{not-json\n");

    expect(resolveAuthProfileStoreIdentityForProfile(secondaryAgentDir, "anthropic:primary")).toBe(
      resolveAuthProfileStoreIdentity(secondaryAgentDir),
    );
  });

  it("fails closed after a bounded cycle of changing lock identities", async () => {
    const identities = [
      path.join(tempDir, "cycle-a", "auth-profiles.json"),
      path.join(tempDir, "cycle-b", "auth-profiles.json"),
    ];
    let identityReads = 0;
    let taskCalls = 0;

    await expect(
      __testing.withAuthProfileStoreIdentityLock({
        resolveIdentity: () => identities[identityReads++ % identities.length]!,
        task: async () => {
          taskCalls += 1;
        },
      }),
    ).rejects.toThrow(
      `auth profile store identity changed during ${__testing.AUTH_STORE_IDENTITY_LOCK_MAX_ATTEMPTS} lock attempts`,
    );
    expect(identityReads).toBe(__testing.AUTH_STORE_IDENTITY_LOCK_MAX_ATTEMPTS * 2);
    expect(taskCalls).toBe(0);
  });
});
