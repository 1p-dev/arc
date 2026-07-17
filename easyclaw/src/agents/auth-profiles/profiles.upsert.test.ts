import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { upsertAuthProfileWithLock } from "./profiles.js";

describe("upsertAuthProfileWithLock", () => {
  let agentDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
    process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-profile-upsert-"));
    authPath = path.join(agentDir, "auth-profiles.json");
  });

  afterEach(() => {
    if (previousSingleStore === undefined) delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
    else process.env.OPENCLAW_AUTH_SINGLE_STORE = previousSingleStore;
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("clears stale failure state while preserving deliberate usage cooldowns", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "openai:work": {
            type: "api_key",
            provider: "openai",
            keyRef: { source: "vault", provider: "easy", id: "old-item" },
          },
        },
        usageStats: {
          "openai:work": {
            lastUsed: 55,
            errorCount: 4,
            cooldownUntil: 456,
            disabledUntil: 789,
            disabledReason: "auth_permanent",
            failureCounts: { auth_permanent: 4 },
            lastFailureAt: 44,
            usageCooldownUntil: 999,
            usageCooldownReason: "meter",
          },
        },
        externalCliRemoved: { "openai:work": { removedAt: 10 } },
      }),
      "utf8",
    );

    const updated = await upsertAuthProfileWithLock({
      profileId: "openai:work",
      credential: {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "vault", provider: "easy", id: "new-item" },
      },
      agentDir,
    });

    expect(updated?.profiles["openai:work"]).toMatchObject({
      keyRef: { source: "vault", provider: "easy", id: "new-item" },
    });
    expect(updated?.usageStats?.["openai:work"]).toEqual({
      lastUsed: 55,
      errorCount: 0,
      lastFailureAt: 44,
      usageCooldownUntil: 999,
      usageCooldownReason: "meter",
    });
    expect(updated?.externalCliRemoved?.["openai:work"]).toBeUndefined();
  });
});
