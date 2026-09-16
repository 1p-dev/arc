/**
 * What `agents.delete {deleteFiles: true}` leaves behind.
 *
 * The reading that produced this file (mai, 0.3.244-dev...884cca9b1): after the
 * call the workspace was gone from `~/.openclaw/workspaces` and was in no trash
 * anywhere, while the agent's directory under `~/.easy/agents` was still
 * standing with one file in it, `.deleted`. Two directories, neither of them
 * where the operator was told to look.
 */

import * as fs from "fs/promises";
import * as nodePath from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { easyStatePath } from "../../canon/paths.js";
import { trashAgentData } from "./trash-agent-data.js";

const AGENT_ID = "throwaway";

let scratch: string;
let previousStateDir: string | undefined;

async function makeFile(...segments: string[]): Promise<string> {
  const target = nodePath.join(...segments);
  await fs.mkdir(nodePath.dirname(target), { recursive: true });
  await fs.writeFile(target, "content\n", "utf-8");
  return target;
}

async function listTrash(): Promise<string[]> {
  return (await fs.readdir(easyStatePath(".trash")).catch(() => [])).toSorted((a, b) => a.localeCompare(b));
}

beforeEach(async () => {
  scratch = await fs.mkdtemp(nodePath.join(process.env.TMPDIR ?? "/tmp", "trash-agent-data-"));
  previousStateDir = process.env.EASY_STATE_DIR;
  process.env.EASY_STATE_DIR = nodePath.join(scratch, "state");
  await fs.mkdir(process.env.EASY_STATE_DIR, { recursive: true });
});

afterEach(async () => {
  if (previousStateDir === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = previousStateDir;
  }
  await fs.rm(scratch, { recursive: true, force: true });
});

describe("trashAgentData", () => {
  it("moves the workspace and the agent directory into <state>/.trash and leaves nothing in place", async () => {
    const workspaceDir = nodePath.join(scratch, "workspaces", AGENT_ID);
    await makeFile(workspaceDir, "notes.md");
    const agentStateDir = easyStatePath("agents", AGENT_ID);
    await makeFile(agentStateDir, "agent", "AGENTS.md");
    await makeFile(agentStateDir, "memory.db");
    const sessionsDir = nodePath.join(scratch, "sessions", AGENT_ID);
    await makeFile(sessionsDir, "transcript.jsonl");

    const report = await trashAgentData({
      agentId: AGENT_ID,
      workspaceDir,
      extraDirs: [nodePath.join(agentStateDir, "agent"), sessionsDir],
    });

    expect(report.failed).toEqual([]);
    // Nothing raw-deleted: every source is now a destination under the trash.
    await expect(fs.access(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(sessionsDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(nodePath.join(agentStateDir, "agent"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(nodePath.join(agentStateDir, "memory.db"))).rejects.toMatchObject({ code: "ENOENT" });

    const entries = await listTrash();
    expect(entries.some((name) => name.startsWith(`ws-${AGENT_ID}-`))).toBe(true);
    expect(entries.some((name) => name.startsWith(`agent-${AGENT_ID}-`))).toBe(true);
    expect(entries.some((name) => name.startsWith(`${AGENT_ID}-`))).toBe(true);

    const agentTrashDir = nodePath.join(
      easyStatePath(".trash"),
      entries.find((name) => name.startsWith(`agent-${AGENT_ID}-`))!,
    );
    expect((await fs.readdir(agentTrashDir)).toSorted((a, b) => a.localeCompare(b))).toEqual(["agent", "memory.db"]);
    const workspaceTrashDir = nodePath.join(
      easyStatePath(".trash"),
      entries.find((name) => name.startsWith(`ws-${AGENT_ID}-`))!,
    );
    expect(await fs.readdir(workspaceTrashDir)).toEqual(["notes.md"]);
  });

  it("leaves the deletion tombstone in place while moving everything beside it", async () => {
    const agentStateDir = easyStatePath("agents", AGENT_ID);
    await makeFile(agentStateDir, ".deleted");
    await makeFile(agentStateDir, "agent.json");

    await trashAgentData({ agentId: AGENT_ID });

    // The marker's reader (writeAgentEntryFileIfChanged) looks for it at this
    // exact path; a tombstone in the trash is a tombstone that stops working.
    expect(await fs.readdir(agentStateDir)).toEqual([".deleted"]);
    const entries = await listTrash();
    const agentTrashDir = nodePath.join(
      easyStatePath(".trash"),
      entries.find((name) => name.startsWith(`agent-${AGENT_ID}-`))!,
    );
    expect(await fs.readdir(agentTrashDir)).toEqual(["agent.json"]);
  });

  it("does not move a workspace that contains the agent's state directory", async () => {
    const workspaceDir = nodePath.dirname(nodePath.dirname(easyStatePath("agents", AGENT_ID)));
    await makeFile(easyStatePath("agents", AGENT_ID), "agent.json");

    const report = await trashAgentData({ agentId: AGENT_ID, workspaceDir });

    expect(await fs.readdir(workspaceDir)).toContain("agents");
    expect(report.moved.some((destination) => nodePath.basename(destination).startsWith(`ws-${AGENT_ID}-`))).toBe(
      false,
    );
  });

  it("gives a second delete of the same id its own destination", async () => {
    const workspaceDir = nodePath.join(scratch, "workspaces", AGENT_ID);
    const taken = nodePath.join(easyStatePath(".trash"), `ws-${AGENT_ID}-${Date.now()}`);
    await makeFile(taken, "first.md");
    await makeFile(workspaceDir, "second.md");

    const report = await trashAgentData({ agentId: AGENT_ID, workspaceDir });

    const destination = report.moved.find((entry) => nodePath.basename(entry).startsWith(`ws-${AGENT_ID}-`));
    expect(destination).toBeDefined();
    expect(destination).not.toBe(taken);
    expect(await fs.readdir(taken)).toEqual(["first.md"]);
    expect(await fs.readdir(destination!)).toEqual(["second.md"]);
  });

  it("treats an absent source as nothing to move, not as a failure", async () => {
    const workspaceDir = nodePath.join(scratch, "workspaces", AGENT_ID);
    await makeFile(workspaceDir, "notes.md");

    const report = await trashAgentData({ agentId: AGENT_ID, workspaceDir: nodePath.join(scratch, "absent") });

    expect(report.failed).toEqual([]);
    expect(report.moved).toEqual([]);
    // The control: the fixture IS writable and IS movable, so an empty report
    // here is the absent source and not a helper that never moves anything.
    expect(await fs.readdir(workspaceDir)).toEqual(["notes.md"]);
    const second = await trashAgentData({ agentId: AGENT_ID, workspaceDir });
    expect(second.moved).toHaveLength(1);
    await expect(fs.access(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
