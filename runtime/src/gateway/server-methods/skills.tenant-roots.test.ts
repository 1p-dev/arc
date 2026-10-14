import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWorkspaceSkillCachesForTest } from "../../agents/skills/workspace.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { ErrorShape } from "../protocol/index.js";
import { skillsHandlers } from "./skills.js";

/**
 * `skills.status` on a container tenant, through the handler the server
 * dispatches to (#751).
 *
 * The reported symptom was this response and nothing else: `ok: true`,
 * `managedSkillsDir: /data/state/skills`, `skills: []`, while 167 skills sat in
 * the config home and every agent loaded them. Nothing below is stubbed except
 * the config snapshot, which is how a running gateway supplies one; the roots,
 * the walk and the listing are the real ones on a real directory tree.
 */

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeSkill(root: string, name: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${name} fixture.`, "---", "", `Body of ${name}.`, ""].join("\n"),
    "utf-8",
  );
}

type StatusPayload = {
  workspaceDir?: string;
  managedSkillsDir?: string;
  skills?: Array<{ name?: string; source?: string }>;
};

/**
 * Call the handler and return what it responded with. The handler only ever
 * reads `params` and `respond` off its context; the cast keeps the rest of the
 * gateway out of a test about path resolution.
 */
async function callSkillsStatus(
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload?: StatusPayload; error?: ErrorShape }> {
  const handler = skillsHandlers["skills.status"];
  if (!handler) {
    throw new Error("skills.status handler is unavailable");
  }
  let result: { ok: boolean; payload?: StatusPayload; error?: ErrorShape } | undefined;
  await Promise.resolve(
    handler({
      req: { type: "req", id: crypto.randomUUID(), method: "skills.status" },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond: (ok, payload, error) => {
        result = { ok, payload: payload as StatusPayload, error };
      },
      context: {} as never,
    }),
  );
  expect(result, "the handler responded").toBeDefined();
  return result as { ok: boolean; payload?: StatusPayload; error?: ErrorShape };
}

beforeEach(() => {
  clearWorkspaceSkillCachesForTest();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  clearWorkspaceSkillCachesForTest();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("skills.status on a container tenant", () => {
  function enterTenant(): { managedDir: string; stateDir: string; workspaceDir: string } {
    const root = makeTempRoot("skills-status-tenant-");
    const home = path.join(root, "home");
    const managedDir = path.join(home, ".1p", "skills");
    const stateDir = path.join(root, "data", "state");
    const workspaceDir = path.join(home, ".1p", "workspaces", "main");
    for (const dir of [managedDir, workspaceDir, path.join(stateDir, "agents")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_HOME", "");
    vi.stubEnv("PLAYER_ONE_HOME", "");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", "");
    vi.stubEnv("PLAYER_ONE_BUNDLED_SKILLS_DIR", makeTempRoot("skills-status-bundled-"));
    vi.stubEnv("PLAYER_ONE_BUNDLED_PLUGINS_DIR", path.join(stateDir, "no-such-bundled-plugins"));
    setRuntimeConfigSnapshot({ agents: { defaults: { workspace: workspaceDir } } } as unknown as PlayerOneConfig);
    return { managedDir, stateDir, workspaceDir };
  }

  it("answers with the config home's skills, not an empty list from the state dir", async () => {
    const { managedDir, stateDir } = enterTenant();
    writeSkill(managedDir, "tenant-managed");

    const res = await callSkillsStatus({});

    expect(res.ok).toBe(true);
    expect(res.payload?.managedSkillsDir).toBe(managedDir);
    // The root it names must be one that exists: naming a directory that is not
    // there is how the empty list read as "this instance has no skills".
    expect(fs.existsSync(res.payload?.managedSkillsDir ?? "")).toBe(true);
    expect(res.payload?.managedSkillsDir?.startsWith(stateDir)).toBe(false);
    expect(res.payload?.skills?.map((entry) => entry.name)).toContain("tenant-managed");
  });

  it("reports the managed source for them, which is what the page groups by", async () => {
    const { managedDir } = enterTenant();
    writeSkill(managedDir, "tenant-managed");

    const res = await callSkillsStatus({});

    const entry = res.payload?.skills?.find((skill) => skill.name === "tenant-managed");
    expect(entry?.source).toBe("player-one-managed");
  });
});
