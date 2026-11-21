import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../../config/io.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { HARNESS_WITHOUT_TOOLS } from "../agent-profiles/layers.js";
import { readAgentProfileRow, recordChosenAgentProfile, recordGuessedAgentProfile } from "../agent-profiles/store.js";
import { systemAgentRefusal } from "../policy/system-agents.js";
import { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { scopeOf } from "./scope.js";
import {
  checkRegisteredSeed,
  seededHarnessAgentEntry,
  seededHarnessAgentName,
  settleSeededHarnessAgent,
} from "./seed.js";
import { SEEDED_HARNESS_AGENTS, type SeededHarnessAgent } from "./seeded.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "./store.js";

/**
 * `claude` and `codex` are seeded as harness agents every instance has, and a
 * seeded agent coming back keeps what the operator set on it. An agent of the
 * id that somebody made as an ordinary agent is not turned into one.
 */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const CLAUDE: SeededHarnessAgent = { agentId: "claude", harness: "claude" };
const CODEX: SeededHarnessAgent = { agentId: "codex", harness: "codex" };

let stateDir = "";
const savedEnv = new Map<string, string | undefined>();
let lines: string[] = [];
const log = { info: (msg: string) => lines.push(msg), warn: (msg: string) => lines.push(`WARN ${msg}`) };

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-seed-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [{ id: "main" }] } })}\n`);
  clearConfigCache();
  clearConfigSnapshotCache();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  loadToolConfigCache();
  lines = [];
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
  clearConfigCache();
  clearConfigSnapshotCache();
  loadToolConfigCache();
});

describe("the seeded harness agents", () => {
  it("are claude on Claude Code and codex on Codex, named for their harness", () => {
    expect(SEEDED_HARNESS_AGENTS).toEqual([CLAUDE, CODEX]);
    expect(seededHarnessAgentName(CLAUDE)).toBe("Claude Code");
    expect(seededHarnessAgentName(CODEX)).toBe("Codex");
  });

  it("are registered with the harness profile's tools: nothing the harness does itself", () => {
    const entry = seededHarnessAgentEntry(CLAUDE, { workspace: "/w/claude", agentDir: "/s/agents/claude" });
    expect(entry).toMatchObject({ id: "claude", workspace: "/w/claude", agentDir: "/s/agents/claude", skills: [] });
    const tools = entry.tools as { alsoAllow?: string[]; deny?: string[] };
    for (const name of HARNESS_WITHOUT_TOOLS) {
      expect(tools.alsoAllow ?? [], name).not.toContain(name);
      expect(tools.deny, name).toContain(name);
    }
    expect(tools.alsoAllow).toEqual(expect.arrayContaining(["teammate", "teammate_send"]));
  });

  it("start with a home, a chosen harness profile, its tool override and the default harness row", async () => {
    await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);
    expect(fs.readFileSync(path.join(playerOneWorkspaceDir("claude"), "AGENTS.md"), "utf8")).toContain("# Claude Code");
    expect(readAgentProfileRow("claude")).toEqual({ agentId: "claude", profile: "harness", provenance: "chosen" });
    expect(getAgentHarness("claude")).toEqual(defaultAgentHarnessRow("claude", "claude"));
    // What it may change starts at its folder, never read-only (Frank's ruling, 21 Nov 2026).
    expect(scopeOf(defaultAgentHarnessRow("claude", "claude"))).toBe("folder");
    expect(getAgentToolConfig("claude")).toMatchObject({ group: "worker" });
    expect(getAgentToolConfig("claude")?.deny).toEqual(expect.arrayContaining(["exec", "read", "web_fetch"]));
    expect(lines.filter((line) => line.startsWith("WARN"))).toEqual([]);
  });

  it("coming back keep the operator's harness row, tool override and instructions", async () => {
    await recordChosenAgentProfile({ agentId: "codex", profile: "harness" });
    await setAgentHarness({ ...defaultAgentHarnessRow("codex", "codex"), account: "own", model: "gpt-5.5" });
    await setAgentToolConfig("codex", { group: "worker", deny: ["exec", "decide"] });
    fs.mkdirSync(playerOneWorkspaceDir("codex"), { recursive: true });
    fs.writeFileSync(path.join(playerOneWorkspaceDir("codex"), "AGENTS.md"), "# Quill\n");

    await settleSeededHarnessAgent(CODEX, playerOneWorkspaceDir("codex"), log);

    expect(getAgentHarness("codex")).toMatchObject({ account: "own", model: "gpt-5.5" });
    expect(getAgentToolConfig("codex")?.deny?.toSorted()).toEqual(["decide", "exec"]);
    expect(fs.readFileSync(path.join(playerOneWorkspaceDir("codex"), "AGENTS.md"), "utf8")).toBe("# Quill\n");
  });

  it("get a missing harness row back on a later boot", async () => {
    await recordChosenAgentProfile({ agentId: "claude", profile: "harness" });
    await checkRegisteredSeed(CLAUDE, log);
    expect(getAgentHarness("claude")).toEqual(defaultAgentHarnessRow("claude", "claude"));
    expect(getAgentHarness("claude")).toMatchObject({ reach: "folder", readOnly: false });
  });

  it("leave an ordinary agent of the id as it is, and say so", async () => {
    await recordGuessedAgentProfile({ agentId: "claude", profile: "worker" });
    await checkRegisteredSeed(CLAUDE, log);
    expect(getAgentHarness("claude")).toBeUndefined();
    expect(readAgentProfileRow("claude")).toMatchObject({ profile: "worker" });
    expect(lines).toEqual([expect.stringContaining("evt=seeded-harness-id-taken agent=claude")]);
  });

  it("cannot be deleted or made the main agent, through the refusal every door reads", () => {
    for (const { agentId } of SEEDED_HARNESS_AGENTS) {
      expect(systemAgentRefusal(agentId, "delete")).toMatchObject({
        error: "protected_system_agent",
        message: expect.stringContaining("cannot be deleted"),
      });
      expect(systemAgentRefusal(agentId, "make_main")?.message).toContain("cannot be made the main agent");
    }
    expect(systemAgentRefusal("robin", "delete")).toBeNull();
  });
});
