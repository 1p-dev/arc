import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { connectOk, installGatewayTestHooks, rpcReq } from "./test-helpers.js";
import { withServer } from "./test-with-server.js";

installGatewayTestHooks({ scope: "suite" });

// The bundled `skills/` tree is not vendored into this repo, so pointing the
// resolver at <cwd>/skills found nothing and the discord row never appeared.
// Build the one skill this test needs instead, which also pins the fixture.
let bundledSkillsDir: string | undefined;
async function createBundledDiscordSkillDir(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skills-status-"));
  const skillDir = path.join(root, "discord");
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      "name: discord",
      "description: Discord channel skill fixture.",
      'metadata: { "openclaw": { "requires": { "config": ["channels.discord.token"] } } }',
      "---",
      "",
      "# Discord",
      "",
    ].join("\n"),
    "utf-8",
  );
  bundledSkillsDir = root;
  return root;
}

afterAll(async () => {
  if (bundledSkillsDir) {
    await fs.rm(bundledSkillsDir, { recursive: true, force: true });
  }
});

describe("gateway skills.status", () => {
  it("does not expose raw config values to operator.read clients", async () => {
    await withEnvAsync(
      { OPENCLAW_BUNDLED_SKILLS_DIR: await createBundledDiscordSkillDir() },
      async () => {
        const secret = "discord-token-secret-abc"; // pragma: allowlist secret
        const { writeConfigFile } = await import("../config/config.js");
        await writeConfigFile({
          session: { mainKey: "main-test" },
          channels: {
            discord: {
              token: secret,
            },
          },
        });

        await withServer(async (ws) => {
          await connectOk(ws, { token: "secret", scopes: ["operator.read"] });
          const res = await rpcReq<{
            skills?: Array<{
              name?: string;
              configChecks?: Array<
                { path?: string; satisfied?: boolean } & Record<string, unknown>
              >;
            }>;
          }>(ws, "skills.status", {});

          expect(res.ok).toBe(true);
          expect(JSON.stringify(res.payload)).not.toContain(secret);

          const discord = res.payload?.skills?.find((s) => s.name === "discord");
          expect(discord).toBeTruthy();
          // formatSkillStatusEntryForWire now strips `requirements` and
          // `configChecks` from every wire entry, so the config surface that
          // used to be redacted field by field is not sent at all.
          expect(discord && "configChecks" in discord).toBe(false);
          expect(discord && "requirements" in discord).toBe(false);
          expect(JSON.stringify(res.payload)).not.toContain("configChecks");
          expect(JSON.stringify(res.payload)).not.toContain("channels.discord.token");
        });
      },
    );
  });
});
