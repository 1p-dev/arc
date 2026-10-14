import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";

it("clears a manual-compaction profile that belongs to another provider", async () => {
  await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "zai:work": { type: "api_key", provider: "zai", key: "sk-test" },
        },
        order: { zai: ["zai:work"] },
      }),
      "utf-8",
    );
    const sessionEntry: SessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      authProfileOverride: "zai:work",
      authProfileOverrideSource: "user",
      authProfileOverrideCompactionCount: 3,
    };
    const sessionStore = { "agent:main:main": sessionEntry };

    const resolved = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "openai",
      agentDir,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:main",
      storePath: undefined,
      isNewSession: false,
    });

    expect(resolved).toBeUndefined();
    expect(sessionStore["agent:main:main"]?.authProfileOverride).toBeUndefined();
    expect(sessionEntry.authProfileOverrideSource).toBeUndefined();
    expect(sessionEntry.authProfileOverrideCompactionCount).toBeUndefined();
  });
});
