// A config write carrying a PARTIAL agents.list must not erase the keys it
// does not mention from the agent's own file.
//
// In files-only mode `readConfigFileSnapshot` / `readConfigFileSnapshotForWrite`
// return an UNCOMPOSED config: openclaw.json holds no `agents.list`, and these
// readers do not merge the per-agent files in. Any writer that builds a list
// against that base -- a merge patch with `mergeObjectArraysById` over an empty
// array, `applyAgentConfig`'s empty-list branch, a legacy migration's
// `ensureAgentEntry` -- produces a ONE-ELEMENT roster. `stageAgentEntryFileChanges`
// then treats every entry in it as full authority for that id and serialises it
// WHOLE over `<state>/agents/<id>/agent.json`.
//
// The only guard is a presence check (`canonicalAgentEntries` returns null for a
// missing array, and the stage is skipped). A list that is present but partial
// has no guard at all, and the write is silent: `stripAgentsListForDisk` removes
// the list from the bytes destined for openclaw.json, so the root document does
// not change, no `.bak` rotates, and no audit line is emitted.
//
// This is the mai incident of 2026-08-31/09-01: `agents/main/agent.json` went
// from a nine-key registration (default, name, workspace, agentDir, skills,
// identity, subagents, tools) to a two-key `{id, tools}` stub, taking the
// operator's default-agent flag, the workspace pointer and a hundred tools with
// it, with nothing in the journal and openclaw.json byte-stable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_FILE_SCHEMA_VERSION, agentFilePath } from "./agent-files.js";
import { createConfigIO } from "./io.js";
import type { OpenClawConfig } from "./types.js";

let tmpDir: string;
let env: NodeJS.ProcessEnv;
let configPath: string;

/** The registration mai's `main` carried, in its exact shape. */
function richMainEntry(stateDir: string): Record<string, unknown> {
  return {
    id: "main",
    default: true,
    name: "Mai",
    workspace: path.join(stateDir, "workspaces", "main"),
    agentDir: path.join(stateDir, "agents", "main"),
    skills: ["sandbox-admin"],
    identity: { name: "Mai", emoji: "F", avatar: "avatar.webp" },
    subagents: { allowAgents: ["*"] },
    tools: { profile: "full", alsoAllow: ["oc_message", "web_search"], deny: ["workspace_delete"] },
  };
}

function bystanderEntry(): Record<string, unknown> {
  return {
    id: "helper",
    name: "Helper",
    skills: [],
    tools: { profile: "coding", alsoAllow: ["web_search"] },
  };
}

function writeAgentFile(agent: Record<string, unknown>): void {
  const dir = path.join(tmpDir, "agents", String(agent.id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "agent.json"),
    `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }, null, 2)}\n`,
    "utf-8",
  );
}

function readAgentEntry(agentId: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(agentFilePath(agentId, env), "utf-8")).agent;
}

function makeIO() {
  return createConfigIO({
    configPath,
    env,
    homedir: () => tmpDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} } as unknown as typeof console,
  });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-files-partial-"));
  env = { OPENCLAW_AGENT_FILES: "only", OPENCLAW_STATE_DIR: tmpDir };
  configPath = path.join(tmpDir, "openclaw.json");
  // Files-only, in the shape a converged install has it: an `agents` block that
  // carries defaults and NO list, plus the version stamp every written config
  // ends up with. Both matter for the silence test below -- the root is only
  // left alone when the stripped candidate is byte-identical to what is there.
  fs.writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        agents: { defaults: {} },
        logging: { level: "info" },
        meta: { lastTouchedVersion: "0.0.0", lastTouchedAt: "2026-08-29T14:51:35.607Z" },
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
  writeAgentFile(richMainEntry(tmpDir));
  writeAgentFile(bystanderEntry());
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("a partial agents.list written against the uncomposed snapshot", () => {
  it("does not compose the per-agent files into the write snapshot", async () => {
    const read = await makeIO().readConfigFileSnapshotForWrite();
    // This is the precondition for the whole defect: the base a writer merges
    // into has no roster, so any list it builds is one element long.
    expect(read.snapshot.config.agents?.list).toBeUndefined();
    expect((read.snapshot.parsed as OpenClawConfig | null)?.agents?.list).toBeUndefined();
  });

  it("must not erase the keys the partial entry does not mention", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    // What a tools-shaped writer produces from that empty base: a roster of one,
    // carrying only the id and the block it meant to change.
    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: [{ id: "main", tools: { profile: "coding", alsoAllow: ["web_search"], deny: [] } }],
        },
      } as OpenClawConfig,
      read.writeOptions,
    );

    const after = readAgentEntry("main");
    // The tools change is the caller's intent and is allowed to land.
    expect(after.tools).toEqual({ profile: "coding", alsoAllow: ["web_search"], deny: [] });
    // Everything the caller never mentioned must survive. At the current head it
    // does not: the entry is reduced to {id, tools}.
    const expected = richMainEntry(tmpDir);
    expect(after.default).toBe(expected.default);
    expect(after.name).toBe(expected.name);
    expect(after.workspace).toBe(expected.workspace);
    expect(after.agentDir).toBe(expected.agentDir);
    expect(after.skills).toEqual(expected.skills);
    expect(after.identity).toEqual(expected.identity);
    expect(after.subagents).toEqual(expected.subagents);
    expect(Object.keys(after).sort()).toEqual(Object.keys(expected).sort());
  });

  it("leaves an agent the partial list never named alone", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();
    const before = fs.readFileSync(agentFilePath("helper", env), "utf-8");

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: { ...read.snapshot.config.agents, list: [{ id: "main", tools: { deny: [] } }] },
      } as OpenClawConfig,
      read.writeOptions,
    );

    // The mirror is upsert-only, so a partial roster cannot DELETE a file. Only
    // the ids it names are overwritten -- which is exactly why the damage on mai
    // was confined to one agent and looked like a targeted edit.
    expect(fs.readFileSync(agentFilePath("helper", env), "utf-8")).toBe(before);
  });

  it("rewrites the agent file without touching the root document or its backup ring", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();
    const rootBefore = fs.readFileSync(configPath, "utf-8");

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: { ...read.snapshot.config.agents, list: [{ id: "main", tools: { deny: [] } }] },
      } as OpenClawConfig,
      read.writeOptions,
    );

    // The agent file DID change -- the control that proves the write landed.
    expect(readAgentEntry("main").tools).toEqual({ deny: [] });
    // And nothing else moved: this is why the incident left no trace to find.
    expect(fs.readFileSync(configPath, "utf-8")).toBe(rootBefore);
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });
});
