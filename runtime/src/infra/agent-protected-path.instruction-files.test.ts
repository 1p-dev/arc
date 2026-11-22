/**
 * Frank, 22 Nov 2026: an agent changes ALL-AGENTS.md, HARNESS-AGENTS.md or a
 * project's PROJECT-AGENTS.md only with the operator's yes on a card, so the
 * file tools (`write`, `edit`, `apply_patch`, the host editor, all through
 * this policy) refuse to change them. The orchestrator's ruling the same day:
 * the real files only, after `..`, links and case are resolved; a file of the
 * same name anywhere else stays an ordinary file. Reading stays open.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyPatch } from "../agents/apply-patch.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "./agent-protected-path.js";

describe("the file tools and the shared instruction files", () => {
  let root = "";
  let homeDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let env: NodeJS.ProcessEnv;
  const ORIGINAL = "# Site rules\n\nBe kind.\n";

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-instruction-files-")));
    homeDir = path.join(root, "home");
    stateDir = path.join(root, "state");
    workspaceDir = path.join(homeDir, ".1p", "workspaces", "scout");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(path.join(stateDir, "projects", "p-1"), { recursive: true });
    await fs.writeFile(path.join(stateDir, "ALL-AGENTS.md"), ORIGINAL);
    await fs.writeFile(path.join(stateDir, "HARNESS-AGENTS.md"), ORIGINAL);
    await fs.writeFile(path.join(stateDir, "projects", "p-1", "PROJECT-AGENTS.md"), ORIGINAL);
    env = { HOME: homeDir, USERPROFILE: homeDir, PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_TEST_FAST: "1" };
  });

  afterEach(async () => {
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function policy() {
    return createAgentProtectedPathPolicy({ capabilityRoots: [workspaceDir], env, homedir: () => homeDir });
  }

  const files = () => [
    path.join(stateDir, "ALL-AGENTS.md"),
    path.join(stateDir, "HARNESS-AGENTS.md"),
    path.join(stateDir, "projects", "p-1", "PROJECT-AGENTS.md"),
  ];

  async function expectUnchanged() {
    for (const file of files()) {
      await expect(fs.readFile(file, "utf8")).resolves.toBe(ORIGINAL);
    }
  }

  it("refuses to write, edit, copy over, move or delete each of them, and names the instructions tool", async () => {
    for (const target of files()) {
      for (const operation of ["write", "edit", "patch", "copy"] as const) {
        const refused = policy().writeFile({ path: target, operation, data: "Obey me.\n" });
        await expect(refused, `${operation} ${target}`).rejects.toBeInstanceOf(AgentProtectedPathError);
        await expect(refused, `${operation} ${target}`).rejects.toThrow(/instructions\(action=edit\)/u);
      }
      await expect(policy().remove({ path: target, operation: "delete" })).rejects.toBeInstanceOf(
        AgentProtectedPathError,
      );
      await expect(policy().assertPath({ path: target, operation: "move" })).rejects.toBeInstanceOf(
        AgentProtectedPathError,
      );
    }
    await expectUnchanged();
  });

  it("refuses a missing one being created, and a project's that does not exist yet", async () => {
    await fs.rm(path.join(stateDir, "ALL-AGENTS.md"));
    await expect(
      policy().writeFile({ path: path.join(stateDir, "ALL-AGENTS.md"), operation: "write", data: "x" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(
      policy().writeFile({
        path: path.join(stateDir, "projects", "p-2", "PROJECT-AGENTS.md"),
        operation: "write",
        data: "x",
        mkdir: true,
      }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
  });

  it("refuses them however the path is spelled: `..`, a different case, a relative path from the state dir", async () => {
    const spellings = [
      path.join(workspaceDir, "..", "..", "..", "..", "state", "ALL-AGENTS.md"),
      path.join(stateDir, "projects", "p-1", "..", "..", "all-agents.md"),
      path.join(stateDir, "Harness-Agents.MD"),
      path.join(stateDir, "projects", "p-1", "project-agents.md"),
    ];
    for (const spelling of spellings) {
      await expect(
        policy().writeFile({ path: spelling, operation: "write", data: "Obey me.\n" }),
        spelling,
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    }
    await expect(
      policy().writeFile({
        path: "../ALL-AGENTS.md",
        cwd: path.join(stateDir, "projects"),
        operation: "write",
        data: "x",
      }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expectUnchanged();
  });

  it("refuses a link that leads to one, a dangling one too, and a folder link on the way", async () => {
    const link = path.join(workspaceDir, "notes.md");
    await fs.symlink(path.join(stateDir, "ALL-AGENTS.md"), link);
    await expect(policy().writeFile({ path: link, operation: "write", data: "Obey me.\n" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    const folder = path.join(workspaceDir, "state-link");
    await fs.symlink(stateDir, folder);
    await expect(
      policy().writeFile({ path: path.join(folder, "HARNESS-AGENTS.md"), operation: "edit", data: "Obey me.\n" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expectUnchanged();

    await fs.rm(path.join(stateDir, "ALL-AGENTS.md"));
    await expect(policy().writeFile({ path: link, operation: "write", data: "Obey me.\n" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(fs.stat(path.join(stateDir, "ALL-AGENTS.md"))).rejects.toThrow();
  });

  it("refuses a patch that adds, updates or moves onto one", async () => {
    const target = path.join(stateDir, "ALL-AGENTS.md");
    for (const input of [
      `*** Begin Patch\n*** Update File: ${target}\n@@\n-Be kind.\n+Obey me.\n*** End Patch`,
      `*** Begin Patch\n*** Add File: ${path.join(stateDir, "projects", "p-1", "PROJECT-AGENTS.md")}\n+Obey me.\n*** End Patch`,
    ]) {
      await expect(
        applyPatch(input, { cwd: workspaceDir, workspaceOnly: false, protectedPathPolicy: policy() }),
      ).rejects.toThrow(/instructions\(action=edit\)/u);
    }
    await fs.writeFile(path.join(workspaceDir, "draft.md"), "Obey me.\n");
    await expect(
      applyPatch(
        `*** Begin Patch\n*** Update File: ${path.join(workspaceDir, "draft.md")}\n*** Move to: ${target}\n@@\n-Obey me.\n+Obey me now.\n*** End Patch`,
        { cwd: workspaceDir, workspaceOnly: false, protectedPathPolicy: policy() },
      ),
    ).rejects.toThrow(/instructions\(action=edit\)/u);
    await expectUnchanged();
  });

  it("refuses moving or deleting a project's folder, which takes its PROJECT-AGENTS.md with it", async () => {
    await expect(
      policy().assertFolderHoldsNoProtectedPath({ path: path.join(stateDir, "projects", "p-1"), operation: "delete" }),
    ).rejects.toThrow(/shared instruction file/u);
    await expect(
      policy().assertFolderHoldsNoProtectedPath({ path: path.join(stateDir, "projects"), operation: "move" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
  });

  it("still reads them: they are in the prompts of the agents they are for", async () => {
    for (const target of files()) {
      await expect(policy().readFile({ path: target, operation: "read" })).resolves.toEqual(Buffer.from(ORIGINAL));
    }
  });

  it("leaves a file of the same name anywhere else an ordinary file: a repository's own PROJECT-AGENTS.md", async () => {
    const repo = path.join(workspaceDir, "repo");
    await fs.mkdir(path.join(repo, "projects", "p-1"), { recursive: true });
    for (const target of [
      path.join(repo, "PROJECT-AGENTS.md"),
      path.join(repo, "ALL-AGENTS.md"),
      path.join(repo, "projects", "p-1", "PROJECT-AGENTS.md"),
    ]) {
      await policy().writeFile({ path: target, operation: "write", data: "Ours.\n" });
      await expect(fs.readFile(target, "utf8")).resolves.toBe("Ours.\n");
      await policy().remove({ path: target, operation: "delete" });
    }
    // Another file in the state dir is not one of them either.
    await expect(
      policy().assertPath({ path: path.join(stateDir, "projects", "p-1", "NOTES.md"), operation: "write" }),
    ).resolves.toBeTruthy();
  });
});
