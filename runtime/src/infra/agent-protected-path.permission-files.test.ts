/**
 * Agents never change permissions (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9 and decision 5), and a plain file write
 * must not be the way round the shell rule. The file tools (`write`, `edit`,
 * `apply_patch` and the host editor) all go through this policy, so the files
 * permissions live in are protected here: the approvals file, the per-agent
 * tool settings (`plugin-state.json`), the agent records and the tool-group
 * database. The live config already was.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyPatch } from "../agents/apply-patch.js";
import { resolveOrchestrationDbPath } from "../player-one-db/orchestration-store-path.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "./agent-protected-path.js";

describe("the file tools and the permission files", () => {
  let root = "";
  let homeDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-permission-files-")));
    homeDir = path.join(root, "home");
    // A state directory apart from ~/.1p, as on a tenant: the approvals
    // file stays under the home directory either way.
    stateDir = path.join(root, "state");
    workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(path.join(homeDir, ".1p"), { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    env = { HOME: homeDir, USERPROFILE: homeDir, PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_TEST_FAST: "1" };
  });

  afterEach(async () => {
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function createPolicy() {
    return createAgentProtectedPathPolicy({ capabilityRoots: [workspaceDir], env, homedir: () => homeDir });
  }

  function approvalsFile() {
    return path.join(homeDir, ".1p", "exec-approvals.json");
  }

  it("refuses to write, edit or delete the approvals file, the tool settings, and the pending permission-request store", async () => {
    const policy = createPolicy();
    for (const target of [
      approvalsFile(),
      path.join(stateDir, "plugin-state.json"),
      path.join(stateDir, "permission-requests-pending.json"),
      path.join(stateDir, "permission-requests-pending.json.1234.abc.tmp"),
      path.join(stateDir, "take-on-cards.json"),
      path.join(stateDir, "take-on-cards.json.1234.abc.tmp"),
    ]) {
      await fs.writeFile(target, "{}\n");
      for (const operation of ["write", "edit"] as const) {
        const refused = policy.writeFile({ path: target, operation, data: '{"loosened":true}' });
        await expect(refused, `${operation} ${target}`).rejects.toBeInstanceOf(AgentProtectedPathError);
        await expect(refused, `${operation} ${target}`).rejects.toThrow(/agents never change permissions/u);
      }
      await expect(policy.remove({ path: target, operation: "delete" })).rejects.toBeInstanceOf(
        AgentProtectedPathError,
      );
      await expect(fs.readFile(target, "utf8")).resolves.toBe("{}\n");
    }
  });

  it("refuses to create the approvals file where there is none yet", async () => {
    const refused = createPolicy().writeFile({ path: approvalsFile(), operation: "write", data: "{}" });

    await expect(refused).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(fs.stat(approvalsFile())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps refusing the agent records and the tool-group database", async () => {
    const policy = createPolicy();
    for (const target of [
      path.join(stateDir, "agents", "nova", "agent.json"),
      resolveOrchestrationDbPath({ stateDir }),
    ]) {
      await expect(
        policy.writeFile({ path: target, operation: "write", data: "{}", mkdir: true }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    }
  });

  it("refuses a patch that adds, updates or moves onto the approvals file", async () => {
    await fs.writeFile(approvalsFile(), "{}\n");
    const scratch = path.join(workspaceDir, "scratch.json");
    await fs.writeFile(scratch, "{}\n");
    const patches = [
      `*** Begin Patch\n*** Update File: ${approvalsFile()}\n@@\n-{}\n+{"defaults":{"mode":"everything"}}\n*** End Patch`,
      `*** Begin Patch\n*** Delete File: ${approvalsFile()}\n*** End Patch`,
      `*** Begin Patch\n*** Update File: ${scratch}\n*** Move to: ${path.join(stateDir, "plugin-state.json")}\n@@\n-{}\n+{"toolConfig":{}}\n*** End Patch`,
    ];

    for (const patch of patches) {
      await expect(
        applyPatch(patch, { cwd: workspaceDir, workspaceOnly: false, protectedPathPolicy: createPolicy() }),
      ).rejects.toThrow(/permissions/u);
    }
    await expect(fs.readFile(approvalsFile(), "utf8")).resolves.toBe("{}\n");
    await expect(fs.stat(path.join(stateDir, "plugin-state.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still lets the agent write its own files beside them", async () => {
    const policy = createPolicy();
    for (const target of [
      path.join(workspaceDir, "exec-approvals-notes.md"),
      path.join(homeDir, ".1p", "notes.txt"),
      path.join(stateDir, "agents", "nova", "workspace", "agent.json"),
    ]) {
      await expect(policy.writeFile({ path: target, operation: "write", data: "ok", mkdir: true })).resolves.toBe(
        undefined,
      );
    }
  });
});
