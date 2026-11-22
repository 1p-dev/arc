/**
 * harness_setup and site_admin on a config that still names the deleted acpx plugin (host.example.com, 22 Nov 2026).
 *
 * harness_setup took `acpx` out of `plugins.allow` itself, and its write failed after raising its card:
 * "partial_write: 1p.json did not retain the requested state (~plugins.allow)". The loaded config left the name out,
 * so the write saw no change and kept the list the file held. Now the boot's legacy migration owns removing what
 * acpx left (`config/retired-acpx-plugin.ts`), harness_setup leaves `plugins` alone, and a write that does drop the
 * name keeps it dropped.
 *
 * Real tools, a real config file and a real write over a temporary state dir.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RETIRED_ACPX_PLUGIN_ID } from "../../config/retired-acpx-plugin.js";
import { captureEnv } from "../../test-utils/env.js";
import { createHarnessCliInstaller } from "../harnesses/cli-install.js";
import { DEFAULT_HARNESS_READINESS_DEPS } from "../harnesses/setup-readiness-deps.js";
import { createHarnessSetupTool } from "./harness-setup.js";

/** The CLI as already there, so the run installs nothing: harness_setup is the operator's own tool, run as theirs. */
const OPERATOR_RUN = {
  agentId: "main",
  senderIsOwner: true,
  reportDeps: {
    cli: createHarnessCliInstaller({
      find: () => "/state/tools/npm/bin/copilot",
      npm: async () => {
        throw new Error("no install in this test");
      },
      prefix: () => "/state/tools/npm",
      now: () => Date.now(),
    }),
    readiness: DEFAULT_HARNESS_READINESS_DEPS,
  },
};
import { createSiteAdminTool } from "./site-admin.js";

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

// What a config written before the round can still hold: acpx's name, its entry and its backend id.
const STORED = {
  plugins: {
    allow: [RETIRED_ACPX_PLUGIN_ID, "email"],
    deny: [RETIRED_ACPX_PLUGIN_ID],
    entries: { [RETIRED_ACPX_PLUGIN_ID]: { enabled: true }, email: { enabled: true } },
  },
  acp: { backend: RETIRED_ACPX_PLUGIN_ID, allowedAgents: ["copilot"] },
};

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let configPath: string;

function persisted(): any {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-setup-retired-acpx-"));
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  fs.writeFileSync(configPath, `${JSON.stringify(STORED, null, 2)}\n`);
});

afterEach(() => {
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a config that still names the deleted acpx plugin", () => {
  it("harness_setup answers ok, turns on the acp block and leaves what acpx left under plugins to the boot", async () => {
    const result = (await createHarnessSetupTool(OPERATOR_RUN).execute("setup", { agent: "copilot" })) as Record<
      string,
      any
    >;

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("ok");
    const file = persisted();
    expect(file.acp.enabled).toBe(true);
    expect(file.acp.dispatch).toEqual({ enabled: true });
    expect(file.acp).not.toHaveProperty("backend");
    expect(file.acp.allowedAgents).toEqual(["copilot"]);
    expect(file.plugins).toEqual(STORED.plugins);
  });

  it("site_admin's write that drops the name from plugins.allow is retained", async () => {
    const result = await createSiteAdminTool().execute("write", {
      action: "update_config",
      section: "plugins",
      updates: { allow: ["email"] },
    });
    const body = JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}");

    expect(body.error).toBeUndefined();
    expect(body.message ?? "").not.toMatch(/partial_write/);
    expect(persisted().plugins.allow).toEqual(["email"]);
  });
});
