import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveAgentFiles } from "./archive-agent-files.js";

/**
 * "Keep files" on an agent's delete (#152): a hard-linked file is left out one by one rather than taking its whole
 * folder with it, and an agent of the same id archived again lands beside the first archive, not refused into it.
 */
describe("an agent's files kept on delete", () => {
  let base: string;
  let agentWorkspace: string;
  let defaultWorkspace: string;
  const archive = () => archiveAgentFiles({ agentWorkspace, defaultWorkspace, agentId: "a" });

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "archive-agent-files-")));
    agentWorkspace = path.join(base, "agent");
    defaultWorkspace = path.join(base, "main");
    fs.mkdirSync(path.join(agentWorkspace, "proj", "node_modules"), { recursive: true });
    fs.mkdirSync(defaultWorkspace);
    fs.writeFileSync(path.join(agentWorkspace, "proj", "notes.md"), "notes");
    fs.writeFileSync(path.join(agentWorkspace, "store.bin"), "shared");
    fs.linkSync(path.join(agentWorkspace, "store.bin"), path.join(agentWorkspace, "proj", "node_modules", "dep.js"));
    fs.symlinkSync("/etc", path.join(agentWorkspace, "outside"));
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("leaves a hard-linked file out and keeps the rest of its folder, a link as a link", async () => {
    const archived = await archive();
    const into = path.join(defaultWorkspace, "_archived-a");
    expect(archived).toEqual({ folder: "_archived-a", notCopied: new Map(), sharedFilesLeftOut: 2 });
    expect(fs.readFileSync(path.join(into, "proj", "notes.md"), "utf8")).toBe("notes");
    expect(fs.readdirSync(path.join(into, "proj", "node_modules"))).toEqual([]);
    expect(fs.existsSync(path.join(into, "store.bin"))).toBe(false);
    expect(fs.readlinkSync(path.join(into, "outside"))).toBe("/etc");
  });

  it("archives an agent of the same id again beside the first archive", async () => {
    await archive();
    expect((await archive()).folder).toBe("_archived-a (copy)");
    expect(fs.readFileSync(path.join(defaultWorkspace, "_archived-a (copy)", "proj", "notes.md"), "utf8")).toBe(
      "notes",
    );
  });
});
