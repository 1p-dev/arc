import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const written = vi.hoisted(() => ({ configs: [] as Array<{ skills?: { forceLoaded: string[]; hinted: string[] } }> }));

vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: vi.fn(async () => undefined),
}));
vi.mock("../../runtime/src/agents/tags/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentTags: vi.fn(),
}));
vi.mock("../../runtime/src/agents/prompt-config/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPromptConfig: vi.fn(async () => null),
  writePromptConfig: vi.fn(async (_workspace: string, config: (typeof written.configs)[number]) => {
    written.configs.push(config);
  }),
}));

import { AGENT_PROFILES } from "../../runtime/src/agents/agent-profiles/table.js";
import { applyPackToAgent } from "../../runtime/src/agents/forge/apply-pack.js";

/**
 * A pack forged onto an agent created with the coding profile leaves it a
 * coding agent (agent profiles, phase 3).
 *
 * The forge runs after `agent_create` and writes two things over what creation
 * left: ROLE.md, and the skills in prompt-config.json. For any other agent it
 * writes a thin role when the creator gave none and the role's whole default
 * skill stack under the pack's skills. Either would undo the profile: the
 * coding role is what tells the agent to look for a repository's AGENTS.md and
 * CLAUDE.md, and the profile's skills are read from the agent's row. A stored
 * list replaces the profile's own skills (never its nano and security ones),
 * so the forge stores the profile's list with the pack's, and none of a role's.
 */

const codingRole = fileURLToPath(new URL("../../runtime/assets/workspace-templates/roles/coding.md", import.meta.url));

let dir: string;
let workspaceDir: string;
const logger = { info: vi.fn(), warn: vi.fn() };

function forge(draft: Record<string, unknown>) {
  return applyPackToAgent({
    workspaceDir,
    newAgentId: "kit",
    draft: { id: "kit", name: "Kit", description: "Fixes the build.", domain: "code", ...draft } as never,
    packSkillsDir: undefined,
    logger,
    refreshSkillIndex: async () => ({ count: 0 }),
  } as never);
}

const role = () => fs.readFile(path.join(workspaceDir, "ROLE.md"), "utf-8");

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "forge-coding-"));
  workspaceDir = path.join(dir, "ws");
  await fs.mkdir(workspaceDir, { recursive: true });
  written.configs.length = 0;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("a pack forged onto a coding agent", () => {
  it("keeps the coding role when the creator wrote none, under the agent's name", async () => {
    await forge({ profile: "coding" });
    const text = await role();
    expect(text).toContain("You are **Kit**.");
    expect(text).toContain((await fs.readFile(codingRole, "utf-8")).trim());
    expect(text).not.toContain("# Role");

    // Control: the same forge with no profile, and with the worker profile, writes the thin role.
    for (const profile of [undefined, "worker"]) {
      await forge(profile ? { profile } : {});
      expect(await role(), String(profile)).toContain("# Role\n\nFixes the build.");
      expect(await role(), String(profile)).not.toContain("CLAUDE.md");
    }
  });

  it("writes the creator's role when there is one", async () => {
    await forge({ profile: "coding", roleBody: "# Release engineer\n\nCuts the release." });
    const text = await role();
    expect(text).toContain("Cuts the release.");
    expect(text).not.toContain("CLAUDE.md");
  });

  it("stores the pack's skills with the profile's own and none of a role's stack", async () => {
    // A stored list replaces the profile's own skills, so the craft rules are
    // stored beside the pack's skill rather than lost to it.
    await forge({ profile: "coding", skills: { forceLoaded: ["pack-skill"], hinted: [] } });
    expect(written.configs.at(-1)?.skills).toEqual({
      forceLoaded: [...AGENT_PROFILES.coding.forceLoadedSkills, "pack-skill"],
      hinted: [],
    });
    expect(written.configs.at(-1)?.skills?.forceLoaded).toContain("coding-best-practices");
    expect(written.configs.at(-1)?.skills?.forceLoaded).not.toContain("nano-loop");

    // Control: without the profile the role's whole stack is stored under the pack's skill.
    await forge({ skills: { forceLoaded: ["pack-skill"], hinted: [] } });
    expect(written.configs.at(-1)?.skills?.forceLoaded).toEqual(expect.arrayContaining(["nano-loop", "pack-skill"]));
  });
});
