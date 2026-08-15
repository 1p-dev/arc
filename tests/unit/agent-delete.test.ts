import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../plugin/src/db.js";
import { getStateDir, setStateDir } from "../../plugin/src/openclaw-paths.js";

// agent_delete — the safe, CONFIRM-LOCKED delete path (there was none: the
// admin TOOL surface had create/update/inspect only, and hand-editing
// openclaw.json is forbidden). Contract under test:
//   - preview by default: no `confirm` (or a wrong one) changes NOTHING
//   - `confirm` must equal the exact agentId to execute
//   - protected: main, default agent, core-provisioned agents
//   - executes the shared teardown: config entry + agent.json + deletion
//     TOMBSTONE (stops the upsert-only mirror resurrecting the id off a
//     stale config write) + profile.json
//   - preview/result enumerate breakage: channel bindings that go dead,
//     cron jobs that fail closed until repointed or deleted
//   - never touches workspace/session/memory data

let stateDir: string;
let previousResolvedStateDir: string;
const savedEnv: Record<string, string | undefined> = {};

vi.mock("openclaw/plugin-sdk/config-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/config-runtime")>()),
  writeConfigFile: vi.fn(async () => {}),
}));

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-delete-"));
  previousResolvedStateDir = getStateDir();
  for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_AGENT_FILES"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  setStateDir(stateDir);
  delete process.env.OPENCLAW_CONFIG_PATH;
  // Vitest defaults agentFilesMode() to "off"; force the real default ("only")
  // so the file-layer deletion path is what's under test.
  process.env.OPENCLAW_AGENT_FILES = "only";

  fs.writeFileSync(
    path.join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [] } }, null, 2),
  );
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Release the SQLite handle before removing the temp dir; on Windows an open
  // orchestration.db can't be unlinked (EBUSY) and the cleanup would throw.
  closeDb();
  setStateDir(previousResolvedStateDir);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function writeAgentFile(id: string, extra: Record<string, unknown> = {}): string {
  const agentDir = path.join(stateDir, "agents", id);
  fs.mkdirSync(agentDir, { recursive: true });
  const filePath = path.join(agentDir, "agent.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify({ schemaVersion: 1, agent: { id, name: id, workspace: path.join(stateDir, "ws", id), ...extra } }, null, 2),
  );
  return filePath;
}

function parse(res: any): any {
  return JSON.parse(res.content[0].text);
}

describe("agent_delete confirm lock", () => {
  it("is a no-change preview without confirm", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    const file = writeAgentFile("scratch-a");
    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-a" }));
    expect(res.deleted).toBe(false);
    expect(res.requires_confirm).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("a WRONG confirm string is still a preview", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    const file = writeAgentFile("scratch-b");
    for (const bad of ["scratch", "SCRATCH-B", "scratch-b ", "yes", true]) {
      const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-b", confirm: bad as any }));
      expect(res.deleted).toBe(false);
      expect(res.requires_confirm).toBe(true);
    }
    expect(fs.existsSync(file)).toBe(true);
  });

  it("preview enumerates channel bindings and cron jobs that will break", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    writeAgentFile("scratch-impact");
    fs.writeFileSync(
      path.join(stateDir, "openclaw.json"),
      JSON.stringify({
        agents: { list: [] },
        bindings: [
          { channel: "telegram", agentId: "scratch-impact", scope: { kind: "chat", id: "123" } },
          { channel: "whatsapp", agentId: "someone-else" },
        ],
      }, null, 2),
    );
    fs.mkdirSync(path.join(stateDir, "cron"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "cron", "jobs.json"),
      JSON.stringify({ version: 1, jobs: [
        { id: "j1", name: "hourly-digest", agentId: "scratch-impact" },
        { id: "j2", name: "other", agentId: "someone-else" },
      ] }),
    );

    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-impact" }));
    expect(res.breaks.channel_bindings_go_dead).toEqual(["telegram:chat:123"]);
    expect(res.breaks.cron_jobs_blocked_until_repointed).toEqual(["hourly-digest"]);

    // reset config for later tests
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify({ agents: { list: [] } }, null, 2));
  });

  it("deletes registration (entry + file + tombstone + profile) when confirm matches exactly", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    const file = writeAgentFile("scratch-c");
    const profile = path.join(stateDir, "agents", "scratch-c", "profile.json");
    fs.writeFileSync(profile, JSON.stringify({ agentId: "scratch-c" }));
    // Data that must survive:
    const ws = path.join(stateDir, "ws", "scratch-c");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "ROLE.md"), "# role\n");
    const sessions = path.join(stateDir, "agents", "scratch-c", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, "abc.jsonl"), "{}\n");
    const db = getDb();
    db.exec(`CREATE TABLE IF NOT EXISTS agent_context_defaults (
      agentId TEXT NOT NULL,
      sourceId TEXT NOT NULL,
      included INTEGER NOT NULL DEFAULT 1,
      maxResults INTEGER,
      priority INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agentId, sourceId)
    )`);
    db.prepare(
      `INSERT OR REPLACE INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 0)`,
    ).run("scratch-c", "fold:scratch-c");

    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-c", confirm: "scratch-c" }));
    expect(res.deleted).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(profile)).toBe(false);
    // The tombstone that blocks mirror resurrection:
    expect(fs.existsSync(path.join(stateDir, "agents", "scratch-c", ".deleted"))).toBe(true);
    // Data untouched:
    expect(fs.existsSync(path.join(ws, "ROLE.md"))).toBe(true);
    expect(fs.existsSync(path.join(sessions, "abc.jsonl"))).toBe(true);
    expect(res.left_behind.session_transcripts).toBe(1);
    expect(res.left_behind.workspace_exists).toBe(true);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM agent_context_defaults WHERE agentId = ?")
        .get("scratch-c"),
    ).toEqual({ count: 0 });
    // The teardown ran as steps and the defining one succeeded:
    expect(res.steps.find((s: any) => s.step === "registration_prune")?.ok).toBe(true);
  });

  it("unregisters Memory Spaces owned by or living inside the deleted agent's workspace", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    const { registerMemorySystem, getMemorySystem } = await import(
      "../../plugin/src/memory-systems.js"
    );
    writeAgentFile("scratch-mem");
    const ws = path.join(stateDir, "ws", "scratch-mem");
    const owned = path.join(ws, "fold");
    const outside = path.join(stateDir, "ws", "keeper", "fold");
    for (const root of [owned, outside]) {
      fs.mkdirSync(path.join(root, "system"), { recursive: true });
      for (const file of ["README.md", "READ.md", "WRITE.md"]) {
        fs.writeFileSync(path.join(root, file), `# ${file}\n`);
      }
      fs.writeFileSync(
        path.join(root, "system", "access.json"),
        JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true } } }),
      );
    }
    registerMemorySystem({
      slug: "scratch-mem-engram",
      workspace_path: ws,
      system_root: owned,
      is_legacy_engram: true,
    });
    registerMemorySystem({
      slug: "keeper-engram",
      workspace_path: path.join(stateDir, "ws", "keeper"),
      system_root: outside,
      is_legacy_engram: true,
    });
    // A sibling whose path merely STARTS with the deleted agent's workspace
    // path. A prefix test instead of a path-relative one would sweep this away
    // and silently unregister an unrelated agent's memory.
    const sibling = path.join(stateDir, "ws", "scratch-mem-other", "fold");
    fs.mkdirSync(path.join(sibling, "system"), { recursive: true });
    for (const file of ["README.md", "READ.md", "WRITE.md"]) {
      fs.writeFileSync(path.join(sibling, file), `# ${file}\n`);
    }
    fs.writeFileSync(
      path.join(sibling, "system", "access.json"),
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true } } }),
    );
    registerMemorySystem({
      slug: "scratch-mem-other-engram",
      workspace_path: path.join(stateDir, "ws", "scratch-mem-other"),
      system_root: sibling,
      is_legacy_engram: true,
    });

    const res = parse(
      await createAgentDeleteTool().execute("t", {
        agentId: "scratch-mem",
        confirm: "scratch-mem",
      }),
    );

    expect(res.deleted).toBe(true);
    // The registration inside the deleted workspace goes, so no Engram scan is
    // left resolving a root that teardown removed. A Space elsewhere is intact.
    expect(getMemorySystem("scratch-mem-engram")).toBeNull();
    expect(getMemorySystem("keeper-engram")).toBeTruthy();
    expect(getMemorySystem("scratch-mem-other-engram")).toBeTruthy();
    expect(res.steps.find((s: any) => s.step === "memory_space_registrations")?.ok).toBe(true);
  });

  it("refuses main, core agents, and the default agent even with confirm", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    const tool = createAgentDeleteTool();

    const main = parse(await tool.execute("t", { agentId: "main", confirm: "main" }));
    expect(main.error).toBe("protected_agent");

    const core = parse(await tool.execute("t", { agentId: "coordinator", confirm: "coordinator" }));
    expect(core.error).toBe("core_agent");

    const file = writeAgentFile("scratch-default", { default: true });
    const dflt = parse(await tool.execute("t", { agentId: "scratch-default", confirm: "scratch-default" }));
    expect(dflt.error).toBe("protected_agent");
    expect(fs.existsSync(file)).toBe(true);
  });

  it("returns not_found for unknown agents", async () => {
    const { createAgentDeleteTool } = await import("../../plugin/src/tools/agent-delete.js");
    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "no-such-agent", confirm: "no-such-agent" }));
    expect(res.error).toBe("not_found");
  });
});
