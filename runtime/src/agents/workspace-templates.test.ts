import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resetWorkspaceTemplateDirCache,
  resolveWorkspaceTemplateDir,
} from "./workspace-templates.js";

describe("resolveWorkspaceTemplateDir", () => {
  afterEach(() => {
    resetWorkspaceTemplateDirCache();
  });

  it("resolves the packaged bootstrap-templates directory that ships the seed templates", async () => {
    const resolved = await resolveWorkspaceTemplateDir();
    expect(path.basename(resolved)).toBe("bootstrap-templates");
    // ensureAgentWorkspace seeds AGENTS.md and USER.md from this directory, so
    // the resolved location must actually contain them (in the src tree during
    // tests, in dist/bootstrap-templates once built).
    await expect(fs.access(path.join(resolved, "AGENTS.md"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(resolved, "USER.md"))).resolves.toBeUndefined();
  });

  it("caches the resolved directory until reset", async () => {
    const first = await resolveWorkspaceTemplateDir();
    const second = await resolveWorkspaceTemplateDir();
    expect(second).toBe(first);

    resetWorkspaceTemplateDirCache();
    const third = await resolveWorkspaceTemplateDir();
    expect(third).toBe(first);
  });
});
