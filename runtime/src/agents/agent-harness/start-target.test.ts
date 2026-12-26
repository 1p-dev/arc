import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { changeMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { readHarnessPoolValue, setRoutingDbPathForTests, writeHarnessPoolValue } from "../routing/store.js";
import { type HarnessAgentTargetResolution, resolveHarnessAgentTarget } from "./start-target.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "./store.js";

/**
 * A harness agent starts on the harness its row names and in its home, or a
 * folder inside it (plan `harness-agents`, decisions 2 and 4). The home is
 * agent-writable, so the folder a start names is checked with links followed:
 * nothing outside the home is ever a harness agent's working folder.
 */

let scratch = "";
let savedHome: string | undefined;
let rows: Record<string, AgentHarnessRow> = {};

function resolve(folder?: string, agentId = "robin"): HarnessAgentTargetResolution {
  return resolveHarnessAgentTarget({ agentId, folder, getHarness: (id) => rows[id] });
}

function refusedFor(folder: string): boolean {
  return resolve(folder).kind === "refused";
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-target-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  rows = { robin: defaultAgentHarnessRow("robin", "claude") };
});

afterEach(() => {
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("where a harness agent starts", () => {
  it("is nothing for an agent with no harness row", () => {
    expect(resolve(undefined, "scout")).toEqual({ kind: "none" });
  });

  it("is its home on its own harness when the start names no folder, and the home is made when missing", () => {
    const resolved = resolve();
    const home = playerOneWorkspaceDir("robin");
    expect(resolved).toMatchObject({
      kind: "target",
      target: { agentId: "robin", harness: "claude", home, cwd: home },
    });
    expect(fs.statSync(home).isDirectory()).toBe(true);
  });

  it("is a folder inside its home, named relative to it or by its absolute path", () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(path.join(home, "repos", "site"), { recursive: true });
    expect(resolve("repos/site")).toMatchObject({ target: { cwd: path.join(home, "repos", "site") } });
    expect(resolve(path.join(home, "repos", "site"))).toMatchObject({
      target: { cwd: path.join(home, "repos", "site") },
    });
    // Not there yet: the spawn makes it, under a parent proved inside.
    expect(resolve("repos/new-clone")).toMatchObject({ target: { cwd: path.join(home, "repos", "new-clone") } });
    // A name that only looks like an escape is a folder of that name.
    expect(resolve("%2e%2e/%2e%2e")).toMatchObject({ target: { cwd: path.join(home, "%2e%2e", "%2e%2e") } });
  });

  it.each([
    ["a step back out", "../kit"],
    ["a deep traversal", "repos/../../../etc"],
    ["an absolute path elsewhere", "/etc"],
    ["another agent's home", "/HOME/kit"],
    ["a backslash path", "..\\kit"],
    ["a NUL byte", "repos\0/x"],
    ["an oversized name", "a/".repeat(400)],
  ])("refuses %s", (_what, folder) => {
    const home = playerOneWorkspaceDir("robin");
    const named = folder.replace("/HOME", path.dirname(home));
    expect(refusedFor(named)).toBe(true);
  });

  it("refuses a folder in its home that is a link out of it, and a new folder under such a link", () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(home, { recursive: true });
    const elsewhere = path.join(scratch, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(home, "escape"));
    expect(refusedFor("escape")).toBe(true);
    expect(refusedFor("escape/new-clone")).toBe(true);
  });

  it("allows a link that stays inside the home", () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(path.join(home, "repos", "site"), { recursive: true });
    fs.symlinkSync(path.join(home, "repos", "site"), path.join(home, "current"));
    expect(resolve("current").kind).toBe("target");
  });

  it("refuses to start in a home that was swapped for a link, to anywhere", () => {
    fs.mkdirSync(resolvePlayerOneWorkspacesDir(), { recursive: true });
    const elsewhere = path.join(scratch, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, playerOneWorkspaceDir("robin"));
    expect(resolve()).toMatchObject({ kind: "refused", error: expect.stringContaining("not a folder of its own") });
    fs.unlinkSync(playerOneWorkspaceDir("robin"));
    fs.mkdirSync(playerOneWorkspaceDir("kit"), { recursive: true });
    fs.symlinkSync(playerOneWorkspaceDir("kit"), playerOneWorkspaceDir("robin"));
    expect(resolve().kind).toBe("refused");
  });
});

describe("a harness agent whose harness Arc no longer runs", () => {
  // Frank, 22 Nov 2026 (Pi) & 15 Dec 2026 (Gemini CLI, D-1215): an agent a row still names a retired harness for starts
  // nothing, and returns a plain notice with no harness ids or tool lists.
  it.each([
    ["pip", "pi", "This agent uses a coding harness that is no longer supported, so it no longer runs."],
    ["gemini-code", "gemini", "Gemini CLI has been replaced by Antigravity. This agent no longer runs."],
  ])("starts nothing for %s (%s) and returns the plain notice", (agentId, retired, expected) => {
    const resolved = resolveHarnessAgentTarget({
      agentId,
      getHarness: () => ({ unavailable: retired }),
    });
    expect(resolved).toMatchObject({ kind: "refused", unavailable: true, error: expected });
    expect(fs.existsSync(playerOneWorkspaceDir(agentId))).toBe(false);
  });
});

describe("a harness agent on a computer paired through Sidekick", () => {
  const MACHINES: Record<string, MachineRecord> = {
    "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
    "web-01": {
      name: "web-01",
      kind: "ssh",
      address: { host: "web-01.example.com", port: 22, user: "deploy", keyRef: "vault:{item-1}" },
      setup: [],
      notes: "",
    },
  };
  const onMachine = (machine: string, folder?: string) => {
    rows.robin = { ...defaultAgentHarnessRow("robin", "codex"), machine };
    return resolveHarnessAgentTarget({
      agentId: "robin",
      folder,
      getHarness: (id) => rows[id],
      readMachine: (name) => MACHINES[name],
    });
  };

  it("goes through to the transport with the computer's node, its home still this installation's", () => {
    const home = playerOneWorkspaceDir("robin");
    expect(onMachine("runner-host")).toMatchObject({
      kind: "target",
      target: { harness: "codex", home, cwd: home, machine: { name: "runner-host", nodeId: "node-7" } },
    });
    rows.robin = defaultAgentHarnessRow("robin", "codex");
    expect(resolve()).toMatchObject({ kind: "target", target: { machine: null } });
  });

  // Hostile: a starter choosing the folder on a computer it cannot see into.
  it.each(["/", "C:\\", "/home/sam", "repos/site", "../.."])("refuses the folder %s for it", (folder) => {
    expect(onMachine("runner-host", folder)).toMatchObject({
      kind: "refused",
      error: expect.stringContaining("leave the folder out"),
    });
  });

  it("omits the computer name from the paired-computer folder refusal when locations are redacted", () => {
    rows.robin = { ...defaultAgentHarnessRow("robin", "codex"), machine: "runner-host" };
    const shown = resolveHarnessAgentTarget({
      agentId: "robin",
      folder: "repos/site",
      getHarness: (id) => rows[id],
      readMachine: (name) => MACHINES[name],
    });
    expect(shown).toMatchObject({
      kind: "refused",
      error: expect.stringContaining("robin runs on runner-host, a computer paired through Sidekick"),
    });

    const redacted = resolveHarnessAgentTarget({
      agentId: "robin",
      folder: "repos/site",
      redactLocations: true,
      getHarness: (id) => rows[id],
      readMachine: (name) => MACHINES[name],
    });
    expect(redacted).toMatchObject({
      kind: "refused",
      error: expect.stringContaining("robin runs on a computer paired through Sidekick"),
    });
    if (redacted.kind === "refused") {
      expect(redacted.error).not.toContain("runner-host");
    }
  });

  it.each([
    ["a machine the list no longer has", "gone-box"],
    ["a server reached over SSH", "web-01"],
  ])("refuses %s, saying who can choose another", (_what, machine) => {
    expect(onMachine(machine)).toMatchObject({
      kind: "refused",
      error: expect.stringContaining("The operator can choose another"),
    });
  });
});

describe("a machine-signed-in harness agent with no computer configured", () => {
  let savedStateDir: string | undefined;

  beforeEach(() => {
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const stateDir = path.join(scratch, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    closePlayerOneDb();
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    setRoutingDbPathForTests(null);
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
  });

  it("refuses with a plain reason and ignores the install-wide defaultMachineId setting", async () => {
    const provenance = { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 };
    await changeMachine("shared-box", () => ({
      write: {
        name: "shared-box",
        kind: "sidekick",
        nodeId: "node-shared",
        setup: [],
        notes: "",
        provenance,
      },
      result: undefined,
    }));
    writeHarnessPoolValue("antigravity", { accounts: [], defaultMachineId: "node-shared" });

    rows.unplaced = defaultAgentHarnessRow("unplaced", "antigravity");
    const resolved = resolveHarnessAgentTarget({
      agentId: "unplaced",
      getHarness: (id) => rows[id],
    });
    expect(resolved).toMatchObject({
      kind: "refused",
      error: expect.stringMatching(/paired computer.*no computer/i),
    });
    // The stored defaultMachineId setting itself stays untouched.
    expect(readHarnessPoolValue("antigravity")).toEqual({ accounts: [], defaultMachineId: "node-shared" });
  });

  it("refuses when neither an agent computer nor a default computer is set", () => {
    rows.unplaced = defaultAgentHarnessRow("unplaced", "antigravity");
    const resolved = resolveHarnessAgentTarget({
      agentId: "unplaced",
      getHarness: (id) => rows[id],
    });
    expect(resolved).toMatchObject({
      kind: "refused",
      error: expect.stringMatching(/paired computer.*no computer/i),
    });
  });

  it("still resolves when the agent row names its own paired computer", () => {
    rows.placed = {
      ...defaultAgentHarnessRow("placed", "antigravity"),
      machine: "work-box",
      signInHome: "work-home",
    };
    const resolved = resolveHarnessAgentTarget({
      agentId: "placed",
      getHarness: (id) => rows[id],
      readMachine: (name) =>
        name === "work-box"
          ? { name: "work-box", kind: "sidekick", nodeId: "node-work", setup: [], notes: "" }
          : undefined,
    });
    expect(resolved).toMatchObject({
      kind: "target",
      target: {
        agentId: "placed",
        harness: "antigravity",
        machine: { name: "work-box", nodeId: "node-work" },
        row: { signInHome: "work-home" },
      },
    });
  });
});
