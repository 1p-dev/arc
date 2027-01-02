import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { getProject, setSystemAgentIds } from "../../projects/store.js";
import { createProjectAdminTool } from "./project-admin.js";

let directory = "";
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-admin-initials-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspace-base");
  setOrchestrationDbPathForTests(join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

async function run(raw: Record<string, unknown>) {
  const result = (await createProjectAdminTool().execute("call-1", raw)) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: Boolean(result.isError), json: JSON.parse(result.content[0].text) };
}

describe("project_admin letters and colors", () => {
  it("sets letters, a named pair, or two custom hex colors and answers with what stands there", async () => {
    const created = await run({
      action: "create",
      name: "Atlas Studio",
      avatar_kind: "initials",
      avatar_letters: "AS",
      avatar_color: "emerald",
    });
    expect(created.isError).toBe(false);
    expect(created.json.projects[0].avatar).toEqual({
      kind: "initials",
      letters: "AS",
      color: "emerald",
    });
    const projectId = created.json.projects[0].id as string;
    expect(getProject(projectId)?.avatar).toEqual({
      kind: "initials",
      value: '{"text":"AS","color":"emerald"}',
    });

    // Update to two custom #rrggbb colors without letters.
    const custom = await run({
      action: "update",
      project: projectId,
      avatar_background: "#1E3A5F",
      avatar_foreground: "#F0F9FF",
    });
    expect(custom.isError).toBe(false);
    expect(custom.json.projects[0].avatar).toEqual({
      kind: "initials",
      background: "#1e3a5f",
      foreground: "#f0f9ff",
    });
    expect(getProject(projectId)?.avatar).toEqual({
      kind: "initials",
      value: '{"bg":"#1e3a5f","fg":"#f0f9ff"}',
    });

    // Update to letters alone, then back to automatic initials, then default.
    const lettersOnly = await run({
      action: "update",
      project: projectId,
      avatar_letters: "é2",
    });
    expect(lettersOnly.json.projects[0].avatar).toEqual({ kind: "initials", letters: "é2" });

    const automatic = await run({
      action: "update",
      project: projectId,
      avatar_kind: "initials",
    });
    expect(automatic.json.projects[0].avatar).toEqual({ kind: "initials" });
    expect(getProject(projectId)?.avatar).toEqual({ kind: "initials" });

    const reset = await run({
      action: "update",
      project: projectId,
      avatar_kind: "default",
    });
    expect(reset.json.projects[0].avatar).toEqual({ kind: "default" });
  });

  it("refuses invalid letters, unknown color names, partial custom colors, or mixed color forms", async () => {
    const created = await run({ action: "create", name: "Guard Test" });
    const projectId = created.json.projects[0].id as string;

    for (const bad of [
      { avatar_letters: "🚀" },
      { avatar_letters: "ABC" },
      { avatar_color: "neon" },
      { avatar_background: "#1e3a5f" },
      { avatar_background: "red", avatar_foreground: "#ffffff" },
      { avatar_color: "emerald", avatar_background: "#1e3a5f", avatar_foreground: "#f0f9ff" },
      { avatar_kind: "icon", avatar_value: "lucide:brain", avatar_letters: "AS" },
    ]) {
      const res = await run({ action: "update", project: projectId, ...bad });
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("keeps letters and colours intact when updating only a project's name", async () => {
    const created = await run({
      action: "create",
      name: "Harbour",
      avatar_kind: "initials",
      avatar_letters: "HB",
      avatar_background: "#1E3A5F",
      avatar_foreground: "#F0F9FF",
    });
    expect(created.isError).toBe(false);
    const projectId = created.json.projects[0].id as string;

    const renamed = await run({
      action: "update",
      project: projectId,
      name: "Harbour North",
    });
    expect(renamed.isError).toBe(false);
    expect(renamed.json.projects[0].name).toBe("Harbour North");
    expect(renamed.json.projects[0].avatar).toEqual({
      kind: "initials",
      letters: "HB",
      background: "#1e3a5f",
      foreground: "#f0f9ff",
    });
    expect(getProject(projectId)?.avatar).toEqual({
      kind: "initials",
      value: '{"text":"HB","bg":"#1e3a5f","fg":"#f0f9ff"}',
    });
  });
});
