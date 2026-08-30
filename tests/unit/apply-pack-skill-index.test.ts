import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ refreshSkillIndex: vi.fn(async () => ({ count: 0 })) }));

// Doubles follow the code: these modules moved into the gateway and import
// their dependencies directly, so a double on the seam is inert.
vi.mock("../../easyclaw/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: vi.fn(async () => undefined),
}));
vi.mock("../../easyclaw/src/agents/tags/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentTags: vi.fn(),
}));
vi.mock("../../easyclaw/src/agents/prompt-config/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPromptConfig: vi.fn(async () => ({})),
  writePromptConfig: vi.fn(async () => {}),
  getDefaultConfig: () => ({}),
}));

import { applyPackToAgent } from "../../easyclaw/src/agents/forge/apply-pack.js";

/**
 * CHUNK 13 PIN -- the skill-index refresh after a pack install.
 *
 * Installing a pack's skills into a new agent's workspace is only half the
 * job: until the search index is refreshed the UI's `skills.status` cannot see
 * them, so a freshly forged agent appears to have no skills until someone
 * restarts the gateway. Nothing fails, nothing logs -- the agent is simply
 * wrong on screen.
 *
 * It must fire ONCE per applied pack, not once per skill, and it must not fire
 * when nothing was installed: a refresh is a full index rebuild, so a
 * per-skill call turns a 12-skill pack into 12 rebuilds.
 */

let dir: string;
let workspaceDir: string;
let packSkillsDir: string;
const logger = { info: vi.fn(), warn: vi.fn() };

async function pack(...slugs: string[]) {
  for (const slug of slugs) {
    const d = path.join(packSkillsDir, slug);
    await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, "SKILL.md"), `# ${slug}\n`);
  }
}

function apply(over: Record<string, unknown> = {}) {
  return applyPackToAgent({
    workspaceDir,
    newAgentId: "forged",
    draft: { id: "forged", name: "Forged" } as never,
    packSkillsDir,
    logger,
    refreshSkillIndex: hooks.refreshSkillIndex,
    ...over,
  } as never);
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "apply-pack-"));
  workspaceDir = path.join(dir, "ws");
  packSkillsDir = path.join(dir, "pack", "skills");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(packSkillsDir, { recursive: true });
  hooks.refreshSkillIndex.mockReset().mockResolvedValue({ count: 0 });
  logger.info.mockReset();
  logger.warn.mockReset();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("the skill-index refresh after applying a pack", () => {
  it("fires ONCE for a pack that installs several skills", async () => {
    await pack("alpha", "beta", "gamma");
    const result = await apply();

    expect(result.installedSkills.sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(hooks.refreshSkillIndex).toHaveBeenCalledTimes(1);
  });

  it("does NOT fire when the pack installed nothing", async () => {
    // An empty pack dir: the install loop runs and adds nothing, so a rebuild
    // would be pure cost.
    await apply();
    expect(hooks.refreshSkillIndex).not.toHaveBeenCalled();
  });

  it("does NOT fire when there is no pack at all", async () => {
    await apply({ packSkillsDir: undefined });
    expect(hooks.refreshSkillIndex).not.toHaveBeenCalled();
  });

  it("does NOT fire when the install fails outright", async () => {
    // The pack dir is a FILE, so the read throws: nothing is installed, and a
    // refresh here would advertise skills that never landed.
    await fs.rm(packSkillsDir, { recursive: true, force: true });
    await fs.writeFile(packSkillsDir, "not a directory");
    await apply();
    expect(hooks.refreshSkillIndex).not.toHaveBeenCalled();
  });

  it("survives a refresh that throws, because the agent is already built", async () => {
    // The skills ARE installed by this point. A failed index refresh must be a
    // warning, not a failed forge that leaves a half-made agent behind.
    await pack("alpha");
    hooks.refreshSkillIndex.mockRejectedValue(new Error("index locked"));

    const result = await apply();
    expect(result.installedSkills).toEqual(["alpha"]);
    expect(logger.warn.mock.calls.some(([m]) => String(m).includes("refresh skill index"))).toBe(
      true,
    );
  });
});
