/**
 * Verifies that `arc-router` (shipped as a hidden child under `skill-data/`) resolves by name for an install's main
 * agent when pinned through `sessionOverrides.skills` (`useStartChat` -> `chat.appendMessage` -> `start-skills.ts` ->
 * `resolveSkillVisibilityFromInputs`), including when the install's main agent has a custom id/name.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetSkillCatalogForTest } from "../agents/skills/catalog/wiring.js";
import {
  clearWorkspaceSkillScanCache,
  ensureOrchestrationSkills,
  resetSearchIndexForTest,
} from "../agents/skills/sync.js";
import {
  resetForceLoadMissReportsForTest,
  resetWorkspaceSkillsCacheForTest,
  resolveSkillVisibilityFromInputs,
} from "../agents/skills/visibility.js";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { playerOneConfigHomePath } from "../canon/paths.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { parseChatSessionOverrides } from "../gateway/server-methods/chat-append/session-overrides.js";
import { pinStartSkills } from "./start-skills.js";

const shipped = resolvePlayerOneBundledContentDir("");
const log = { info: () => {}, warn: () => {} };

let home: string;
let workspace: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "start-skills-arc-router-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = join(home, ".1p", "workspaces", "main");
  mkdirSync(join(workspace, "skills"), { recursive: true });
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  resetWorkspaceSkillsCacheForTest();
  resetForceLoadMissReportsForTest();

  const bundle = join(home, "bundle");
  cpSync(join(shipped, "skill-data", "arc-router"), join(bundle, "skill-data", "arc-router"), {
    recursive: true,
  });
  // Sentinel skill so ensureOrchestrationSkills treats the bundle as valid.
  cpSync(join(shipped, "skills", "skill-router"), join(bundle, "skills", "skill-router"), {
    recursive: true,
  });
  await ensureOrchestrationSkills(log, [bundle]);
});

afterEach(() => {
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  resetWorkspaceSkillsCacheForTest();
  resetForceLoadMissReportsForTest();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("sessionOverrides.skills resolves arc-router for main", () => {
  it.each(["main", "nova"])("pins and force-loads arc-router for agent %s from hidden skill-data", async (agentId) => {
    const parsed = parseChatSessionOverrides({ skills: ["arc-router"] });
    expect(parsed).toEqual({ ok: true, value: { skills: ["arc-router"] } });
    if (!parsed.ok || !parsed.value) {
      throw new Error("unexpected parse failure");
    }

    const sessionKey = `agent:${agentId}:aa:start-arc-test`;
    const storePath = resolveStorePath(undefined, { agentId });
    const pinned = pinStartSkills(undefined, parsed.value.skills ?? []);
    expect(pinned).toEqual(["arc-router"]);

    await SessionStore.upsert(storePath, sessionKey, {
      sessionId: "start-arc-test",
      updatedAt: Date.now(),
      loadedSkills: pinned,
    });

    expect(existsSync(playerOneConfigHomePath("skill-data", "arc-router", "SKILL.md"))).toBe(true);

    const visibility = await resolveSkillVisibilityFromInputs(
      {
        effective: { forceLoaded: [], hinted: [] },
        isSandbox: false,
        modeForced: [],
        searchIndex: [],
        discoverWorkspaceSkills: async () => [],
        discoverProjectSkills: async () => [],
      },
      agentId,
      sessionKey,
      workspace,
    );

    const arcRouter = visibility.forceLoaded.find((skill) => skill.name === "arc-router");
    expect(arcRouter).toBeDefined();
    expect(arcRouter?.path).toBe(playerOneConfigHomePath("skill-data", "arc-router", "SKILL.md"));
    expect(arcRouter?.content).toContain("name: arc-router");
  });
});
