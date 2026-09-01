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
// The only guard WAS a presence check (`canonicalAgentEntries` returns null for
// a missing array, and the stage is skipped). A list that was present but
// partial had no guard at all, and the write was silent: `stripAgentsListForDisk`
// removes the list from the bytes destined for openclaw.json, so the root
// document does not change and no `.bak` rotates.
//
// This is the mai incident of 2026-08-31/09-01: `agents/main/agent.json` went
// from a nine-key registration (default, name, workspace, agentDir, skills,
// identity, subagents, tools) to a two-key `{id, tools}` stub, taking the
// operator's default-agent flag, the workspace pointer and a hundred tools with
// it, with nothing in the journal and openclaw.json byte-stable.
//
// The guard (#663) keys on the ROSTER rather than the entry: a candidate that
// covers every file-backed agent is authoritative for the entries it names and
// replaces them whole, so every writer that legitimately shrinks an entry (the
// boot sweep's `stripUnknownAgentKeys`, the engram canonicaliser, the legacy
// `heartbeat` -> `sentry` rename, a `config.patch` null-deletion) is unchanged.
// A candidate that omits a file-backed agent demonstrably never read the roster,
// so its entries are applied as shallow patches instead. The tests below pin
// both sides, and the write is no longer silent.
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

let warnings: string[];

function makeIO() {
  return createConfigIO({
    configPath,
    env,
    homedir: () => tmpDir,
    logger: {
      info: () => {},
      warn: (message: string) => warnings.push(message),
      error: () => {},
    } as unknown as typeof console,
  });
}

beforeEach(() => {
  warnings = [];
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
  // This WAS the precondition for the whole defect: the base a writer merged
  // into carried no roster, so any list it built was one element long. The
  // write baseline now composes, so a writer that reads through it sees the
  // real roster and cannot build a partial one by accident.
  it("composes the per-agent files into the write snapshot's config", async () => {
    const read = await makeIO().readConfigFileSnapshotForWrite();
    expect(read.snapshot.config.agents?.list?.map((entry) => entry.id)).toEqual(["helper", "main"]);
    expect(read.snapshot.config.agents?.list?.find((entry) => entry.id === "main")?.name).toBe(
      "Mai",
    );
  });

  it("leaves the write snapshot's SOURCE views mirroring the file on disk", async () => {
    const read = await makeIO().readConfigFileSnapshotForWrite();
    // `config set`/`unset`, env-ref restoration and the root byte comparison
    // all read these. Composing into them would write agents.list back into
    // openclaw.json, which files-only mode exists to prevent.
    expect((read.snapshot.parsed as OpenClawConfig | null)?.agents?.list).toBeUndefined();
    expect((read.snapshot.resolved as OpenClawConfig | null)?.agents?.list).toBeUndefined();
    expect(read.snapshot.raw).not.toContain("list");
  });

  it("does NOT compose the plain read, which is served from a cache blind to in-place edits", async () => {
    // The snapshot cache keys on the agents DIRECTORY mtime, which moves on an
    // add or a remove but not on an in-place agent.json edit. Composing here
    // would let it serve a stale roster; the write baseline bypasses the cache
    // (R19), so it composes safely and this one does not.
    const snapshot = await makeIO().readConfigFileSnapshot();
    expect(snapshot.config.agents?.list).toBeUndefined();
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

  // The same edit written the way a real writer writes it: merged by id into
  // the roster it just read. Against the old uncomposed baseline this produced
  // the one-element roster that started the incident; against the composed one
  // it produces a full roster, so the entry is authoritative and lands whole.
  it("a writer that merges into the roster it read keeps every agent", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();
    const nextTools = { profile: "coding", alsoAllow: ["web_search"], deny: [] };

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: (read.snapshot.config.agents?.list ?? []).map((entry) =>
            entry.id === "main" ? { ...entry, tools: nextTools } : entry,
          ),
        },
      } as OpenClawConfig,
      read.writeOptions,
    );

    const after = readAgentEntry("main");
    expect(after.tools).toEqual(nextTools);
    expect(Object.keys(after).sort()).toEqual(Object.keys(richMainEntry(tmpDir)).sort());
    expect(readAgentEntry("helper").name).toBe("Helper");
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
    // The root document still does not move, and no .bak rotates: that half of
    // the incident is by design (`.bak` backs up the ROOT, and rotating it for
    // an agent-file-only commit would cost a generation of real history).
    expect(fs.readFileSync(configPath, "utf-8")).toBe(rootBefore);
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });

  // The other half of the damage was that the write left NO trace: the root was
  // byte-stable, so `Config overwrite:` never fired and the journal recorded
  // nothing at all while a registration was rewritten. It now says so.
  it("logs the agent file it rewrote, naming the writer and the keys it kept", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: { ...read.snapshot.config.agents, list: [{ id: "main", tools: { deny: [] } }] },
      } as OpenClawConfig,
      { ...read.writeOptions, writerLabel: "unit-probe" },
    );

    const line = warnings.find((entry) => entry.includes("agents/main/agent.json"));
    expect(line).toBeDefined();
    expect(line).toContain("agent-files: write");
    expect(line).toContain("writer=unit-probe");
    // The preserved keys are the ones the caller never mentioned -- exactly the
    // list whose disappearance nobody could see on mai.
    expect(line).toContain("preserved=agentDir,default,identity,name,skills,subagents,workspace");
    // Control: the bystander was not written, so it is not reported as written.
    expect(warnings.some((entry) => entry.includes("agents/helper/agent.json"))).toBe(false);
  });

  it("records the agent file in the write audit trail, which the root hash cannot show", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: { ...read.snapshot.config.agents, list: [{ id: "main", tools: { deny: [] } }] },
      } as OpenClawConfig,
      read.writeOptions,
    );

    const auditPath = path.join(tmpDir, "logs", "config-audit.jsonl");
    const records = fs
      .readFileSync(auditPath, "utf-8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { previousHash: string; nextHash: string; agentFiles: unknown[] },
      );
    const record = records.at(-1)!;
    expect(record.agentFiles).toEqual([
      {
        id: "main",
        action: "write",
        preservedKeys: [
          "agentDir",
          "default",
          "identity",
          "name",
          "skills",
          "subagents",
          "workspace",
        ],
        removedKeys: [],
      },
    ]);
    // The root did not move, so without `agentFiles` this record describes a
    // write that changed nothing.
    expect(record.nextHash).toBe(record.previousHash);
  });
});

describe("a roster that covers every file-backed agent", () => {
  // The control for the guard above: a writer that demonstrably read the whole
  // roster is authoritative, and the keys it drops really are dropped. Without
  // this the guard would be a merge that can never delete, which would silently
  // break `stripUnknownAgentKeys` (a resurrected unknown key fails
  // AgentEntrySchema.strict() and takes the whole boot sweep down with it).
  it("replaces the entry whole, so the keys it drops are gone", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: [
            { id: "main", default: true, name: "Mai", tools: { profile: "full" } },
            bystanderEntry(),
          ],
        },
      } as OpenClawConfig,
      read.writeOptions,
    );

    const after = readAgentEntry("main");
    expect(Object.keys(after).sort()).toEqual(["default", "id", "name", "tools"]);
    expect(after.workspace).toBeUndefined();
    expect(after.identity).toBeUndefined();
    const line = warnings.find((entry) => entry.includes("agents/main/agent.json"));
    expect(line).toContain("removed=agentDir,identity,skills,subagents,workspace");
  });

  it("leaves an untouched agent's file byte-identical", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();
    const before = fs.readFileSync(agentFilePath("helper", env), "utf-8");

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: [richMainEntry(tmpDir), bystanderEntry()],
        },
      } as OpenClawConfig,
      read.writeOptions,
    );

    expect(fs.readFileSync(agentFilePath("helper", env), "utf-8")).toBe(before);
    expect(warnings.some((entry) => entry.includes("agent-files:"))).toBe(false);
  });
});

describe("a writer that declares itself authoritative", () => {
  // The escape hatch, and the reason a merge that can NEVER delete would be its
  // own bug. Its production user is the boot migrator: it materialises the
  // legacy agents.list array (which may name fewer agents than are already
  // file-backed, so its roster is partial) and then verifies each file
  // deep-equals what it wrote. A patch would leave a stale key behind and fail
  // that check, refusing a migration that is correct.
  it("replaces the entry whole even though its roster is partial", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: [{ id: "main", name: "Mai", tools: { profile: "full" } }],
        },
      } as OpenClawConfig,
      { ...read.writeOptions, agentFileAuthoritativeIds: ["main"] },
    );

    expect(Object.keys(readAgentEntry("main")).sort()).toEqual(["id", "name", "tools"]);
  });

  it("does not make an id it never declared authoritative", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: [{ id: "helper", tools: { profile: "full" } }],
        },
      } as OpenClawConfig,
      { ...read.writeOptions, agentFileAuthoritativeIds: ["main"] },
    );

    // helper was not declared, and the roster does not cover main, so helper is
    // patched: its name survives while its tools change.
    const after = readAgentEntry("helper");
    expect(after.name).toBe("Helper");
    expect(after.tools).toEqual({ profile: "full" });
  });
});

describe("an agent the files do not carry yet", () => {
  it("is created from the candidate entry alone", async () => {
    const io = makeIO();
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile(
      {
        ...read.snapshot.config,
        agents: {
          ...read.snapshot.config.agents,
          list: [{ id: "fresh", name: "Fresh", tools: { profile: "coding" } }],
        },
      } as OpenClawConfig,
      read.writeOptions,
    );

    // The roster is partial (it names neither main nor helper), but there is no
    // file to patch over, so the entry lands exactly as written.
    expect(readAgentEntry("fresh")).toEqual({
      id: "fresh",
      name: "Fresh",
      tools: { profile: "coding" },
    });
    expect(warnings.find((entry) => entry.includes("agents/fresh/agent.json"))).toContain(
      "agent-files: create",
    );
    // And the agents it never named are untouched -- the mirror stays upsert-only.
    expect(readAgentEntry("main").name).toBe("Mai");
  });
});
