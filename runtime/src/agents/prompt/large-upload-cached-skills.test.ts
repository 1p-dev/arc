/**
 * A pending large upload leaves the cached system prompt alone (A-1125-69).
 *
 * The skills sections are the cached prefix, and nothing whose value changes
 * between turns of one session may sit there (ruling of 2026-09-11). A pending
 * upload used to force-load the `attachment` skill into them, so the prefix
 * moved when the upload landed and again when it expired 30 minutes later.
 * The upload's own block rides the uncached tail and tells the agent to load
 * the skill itself.
 *
 * The resolver below answers for every name, `attachment` included, so a
 * force-load that came back would show in the sections and fail the test.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../skills/visibility-resolve.js", () => ({
  resolveSkillVisibility: async () => ({
    forceLoaded: [{ name: "nano-core", content: "# nano-core", path: "/skills/nano-core/SKILL.md" }],
    hinted: [],
    discoverable: [],
  }),
}));
vi.mock("../skills/resolution.js", () => ({
  resolveSkillWithContext: async (name: string) => ({
    dir: `/skills/${name}`,
    skillFile: `/skills/${name}/SKILL.md`,
    content: `# ${name}`,
    source: "bundled",
  }),
}));

const { getDefaultConfig } = await import("../prompt-config/config.js");
const { clearLargeUploads, getPendingLargeUploadsForDir, maybeRecordUpload, renderLargeUploadSection } =
  await import("../../workspaces/large-upload-tracker.js");
const { buildSkillSections } = await import("./skill-injections.js");

const WORKSPACE_ID = "ws-large-upload-cached-skills";
let workspaceDir: string;

async function sections() {
  return await buildSkillSections({
    promptConfig: getDefaultConfig("worker"),
    agentId: "coder",
    sessionKey: "agent:coder:main",
    workspaceDir,
    promptSource: "channel",
    gatewayChannel: undefined,
    event: { messages: [] },
  });
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "large-upload-cached-skills-"));
});

afterEach(() => {
  clearLargeUploads(WORKSPACE_ID);
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe("a pending large upload", () => {
  it("leaves the cached skills sections byte-identical", async () => {
    const before = await sections();

    expect(
      maybeRecordUpload({ workspaceId: WORKSPACE_ID, workspaceRoot: workspaceDir, path: "dump.zip", sizeBytes: 1024 }),
    ).toBe(true);
    // THE CONTROL: the upload is pending for this workspace, as the prompt hook sees it.
    expect(getPendingLargeUploadsForDir(workspaceDir)).toHaveLength(1);
    const pending = await sections();

    expect(pending.shared).toBe(before.shared);
    expect(pending.roleSpecific).toBe(before.roleSpecific);
    expect(pending.agentSpecific).toBe(before.agentSpecific);
    expect(pending.forceLoadedNames).toEqual(before.forceLoadedNames);
    expect(pending.forceLoadedNames).not.toContain("attachment");
    // And the sections are not empty, so equality is not two blanks agreeing.
    expect(before.forceLoadedNames).toContain("nano-core");
  });

  it("tells the agent, in its tail block, to load the attachment skill", () => {
    maybeRecordUpload({ workspaceId: WORKSPACE_ID, workspaceRoot: workspaceDir, path: "dump.zip", sizeBytes: 1024 });
    const block = renderLargeUploadSection(getPendingLargeUploadsForDir(workspaceDir));

    expect(block).toContain("load it with `skills_load`");
    expect(block).not.toContain("force-loaded");
    expect(block).toContain("`dump.zip` (1KB, archive)");
  });

  // Review of #344, P3 1: a sandboxed agent has `sandbox_skills_load`, not `skills_load`, and may not list the skill, so
  // the note names its own tool and keeps the steps that matter in the tail.
  it("names a sandboxed agent's own loader and keeps the key steps in the tail", () => {
    maybeRecordUpload({ workspaceId: WORKSPACE_ID, workspaceRoot: workspaceDir, path: "dump.zip", sizeBytes: 1024 });
    const block = renderLargeUploadSection(getPendingLargeUploadsForDir(workspaceDir), { sandboxed: true });

    expect(block).toContain("load it with `sandbox_skills_load`");
    expect(block).not.toContain("`skills_load`");
    expect(block).toContain("do NOT blindly unpack a big archive");
  });
});
