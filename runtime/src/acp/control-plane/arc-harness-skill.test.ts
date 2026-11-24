/**
 * The `arc-harness` skill as a harness in an arc receives it, through the real resolver and the real notes: the
 * child rung the boot sync installs it to, the shared note, and the harness agent's own note in its workspace, as
 * context_search gives them (T-7b503022539d). The hand-over and first-prompt tests mock this loader, so a miss here
 * would only show as the old words there.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { sharedSkillNotesDir } from "../../agents/skills/notes.js";
import { playerOneConfigHomePath } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { ARC_HARNESS_SKILL, loadArcHarnessSkill } from "./arc-harness-skill.js";

const SESSION = "agent:arc-coder:acp:11111111-1111-4111-8111-111111111111";
const SHIPPED = fs.readFileSync(
  path.resolve(import.meta.dirname, "../../../assets/skill-data/arc-harness/SKILL.md"),
  "utf8",
);
const ENV = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR"] as const;

let home: string;
let saved: Partial<Record<(typeof ENV)[number], string>>;

function write(dir: string, file: string, text: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), text, "utf8");
}

/** The skill where the boot sync installs every child skill. */
function installSkill() {
  write(playerOneConfigHomePath("skill-data", ARC_HARNESS_SKILL), "SKILL.md", SHIPPED);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arc-harness-skill-"));
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
});

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the arc-harness skill a harness is given", () => {
  it("resolves the shipped skill from the child rung, with its shared note, and names no file", async () => {
    installSkill();
    write(sharedSkillNotesDir(ARC_HARNESS_SKILL), "NOTES.md", "- 2026-11-23 A shared note on the skill.\n");

    const text = (await loadArcHarnessSkill(SESSION)) ?? "";

    expect(text.startsWith("# Working in an arc, as a harness")).toBe(true);
    expect(text).toContain("`workspace_read_file`");
    expect(text).toContain("A shared note on the skill.");
    expect(text).not.toContain("disable-model-invocation");
    expect(text).not.toContain(`skill-data${path.sep}${ARC_HARNESS_SKILL}`);
  });

  it("attaches the harness agent's own note, from its workspace, as context_search does", async () => {
    installSkill();
    const workspace = resolveAgentWorkspaceDir(loadConfig(), "arc-coder");
    write(path.join(workspace, "skills", ARC_HARNESS_SKILL), "NOTES.md", "- 2026-11-23 The agent's own note.\n");

    expect(await loadArcHarnessSkill(SESSION)).toContain("The agent's own note.");
  });

  it("gives nothing when the skill is not installed, so the caller keeps the words a harness outside an arc gets", async () => {
    expect(await loadArcHarnessSkill(SESSION)).toBeUndefined();
  });
});
