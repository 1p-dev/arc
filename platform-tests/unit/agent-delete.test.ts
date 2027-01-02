import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureEngramCoordinatorClient } from "../../runtime/src/engram/coordinator-bridge.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";

// agent_delete — the safe, CONFIRM-LOCKED delete path (there was none: the
// admin TOOL surface had create/update/inspect only, and hand-editing
// 1p.json is forbidden). Contract under test:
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
const savedEnv: Record<string, string | undefined> = {};

const dbRuntime = vi.hoisted(() => ({ openError: undefined as Error | undefined }));
const sandboxRuntime = vi.hoisted(() => ({
  deprovisionSandboxUser: vi.fn(async () => {}),
}));
const configRuntime = vi.hoisted(() => ({
  writeConfigFile: vi.fn(),
  writeError: undefined as unknown,
}));
// Fold, off by default so every case that is not about it runs exactly as
// before (no fixture here binds a workspace to a Fold project). The Memory
// Space step reaches it through fold-manager's own client accessor, so the
// double sits on fold-client.
const foldRuntime = vi.hoisted(() => ({
  configured: false,
  client: { deleteProject: vi.fn(), getProject: vi.fn() },
}));

// The double sits on the STORE, not on the `player-one-orchestration-db` seam that
// re-exports it. Two paths open this database during a delete -- the plugin's
// `agent-delete-core.ts` through the seam, and the runtime's Memory Space
// registry directly since chunk 08 moved it -- and a double on the seam is
// inert for the second. It was: the `memory_space_registrations` step went on
// succeeding while the test claimed the database could not open.
vi.mock("../../runtime/src/player-one-db/orchestration-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/player-one-db/orchestration-store.js")>();
  return {
    ...actual,
    getOrchestrationDb: (...args: Parameters<typeof actual.getOrchestrationDb>) => {
      if (dbRuntime.openError) throw dbRuntime.openError;
      return actual.getOrchestrationDb(...args);
    },
  };
});

// The delete's config write goes through the runtime's transaction
// (player-one/plugin-sdk/player-one-config -> runtime/src/config/mutate.ts), which
// imports writeConfigFile from the runtime's io module directly. The double
// therefore sits on that module: a factory on the plugin-sdk config-runtime
// namespace would be inert here (nothing on this path reads it), and the
// fail-close cases below would pass a delete they claim to refuse.
vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/config/io.js")>()),
  writeConfigFile: configRuntime.writeConfigFile,
}));

vi.mock("../../runtime/src/agents/registry/create.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/registry/create.js")>()),
  deprovisionSandboxUser: sandboxRuntime.deprovisionSandboxUser,
}));

// The disconnect reaches rclone and its config file, so it is replaced; the other cases here mount no drive that exists.
const syncRuntime = vi.hoisted(() => ({ disconnect: vi.fn() }));
vi.mock("../../runtime/src/workspaces/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/workspaces/sync.js")>()),
  workspaceRemotesDisconnect: syncRuntime.disconnect,
}));

vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  isFoldConfigured: () => foldRuntime.configured,
  getFoldClient: async () => (foldRuntime.configured ? foldRuntime.client : null),
  getFoldBaseUrl: () => (foldRuntime.configured ? "http://fold.test.invalid:3030" : null),
}));

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-delete-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES", "PLAYER_ONE_HOME"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  // The teardown takes the agent's entry out of exec-approvals.json, which is
  // under the config home: this run's, not the machine's.
  process.env.PLAYER_ONE_HOME = stateDir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  // Vitest defaults agentFilesMode() to "off"; force the real default ("only")
  // so the file-layer deletion path is what's under test.
  process.env.PLAYER_ONE_AGENT_FILES = "only";

  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify({ agents: { list: [] } }, null, 2));
});

beforeEach(() => {
  // Agent teardown now removes each Space's coordinator row before unregistering
  // it (#643), so the teardown path needs a coordinator client. Without one it
  // fails closed and `memory_space_registrations` reports not-ok -- which is the
  // correct product behaviour, but it is not what these tests are about.
  configureEngramCoordinatorClient({
    getMemoryStates: async () => [],
    triggerSleep: async () => {
      throw new Error("not used in agent-delete tests");
    },
    updateMemorySettings: async () => {
      throw new Error("not used in agent-delete tests");
    },
    deleteMemory: async (slug: string) => ({
      slug,
      memorySettingsDeleted: true,
      queueItemSettled: false,
      cancelledRunId: null,
    }),
  } as never);
  dbRuntime.openError = undefined;
  foldRuntime.configured = false;
  syncRuntime.disconnect.mockReset();
  foldRuntime.client.deleteProject.mockReset();
  foldRuntime.client.getProject.mockReset();
  sandboxRuntime.deprovisionSandboxUser.mockClear();
  configRuntime.writeError = undefined;
  configRuntime.writeConfigFile.mockReset();
  configRuntime.writeConfigFile.mockImplementation(async (_config, options) => {
    if (configRuntime.writeError && (configRuntime.writeError as { persisted?: unknown }).persisted !== true) {
      throw configRuntime.writeError;
    }
    for (const agentId of options?.agentFileDeleteIds ?? []) {
      const agentDir = path.join(stateDir, "agents", agentId);
      fs.rmSync(path.join(agentDir, "agent.json"), { force: true });
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, ".deleted"), "central-delete\n");
    }
    if (configRuntime.writeError) throw configRuntime.writeError;
  });
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Release the SQLite handle before removing the temp dir; on Windows an open
  // orchestration.db can't be unlinked (EBUSY) and the cleanup would throw.
  closeDb();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function writeAgentFile(id: string, extra: Record<string, unknown> = {}): string {
  const agentDir = path.join(stateDir, "agents", id);
  fs.mkdirSync(agentDir, { recursive: true });
  const filePath = path.join(agentDir, "agent.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        schemaVersion: 1,
        agent: { id, name: id, workspace: path.join(stateDir, "ws", id), ...extra },
      },
      null,
      2,
    ),
  );
  return filePath;
}

function parse(res: any): any {
  return JSON.parse(res.content[0].text);
}

async function seedFailedDeleteFixture(id: string) {
  const agentFile = writeAgentFile(id);
  const profile = path.join(stateDir, "agents", id, "profile.json");
  fs.writeFileSync(profile, `${JSON.stringify({ agentId: id, role: "worker" })}\n`);
  const workspace = path.join(stateDir, "ws", id);
  fs.mkdirSync(workspace, { recursive: true });
  const role = path.join(workspace, "ROLE.md");
  fs.writeFileSync(role, `# ${id}\n`);

  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO workspaces
       (id, slug, name, localPath, isDefault, createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'agent')`,
  ).run(`ws-${id}`, `ws-${id}`, id, workspace, now, now, id);

  const memoryRoot = path.join(workspace, "fold");
  fs.mkdirSync(path.join(memoryRoot, "system"), { recursive: true });
  for (const file of ["README.md", "READ.md", "WRITE.md"]) {
    fs.writeFileSync(path.join(memoryRoot, file), `# ${file}\n`);
  }
  fs.writeFileSync(
    path.join(memoryRoot, "system", "access.json"),
    JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true } } }),
  );
  const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
  registerMemorySystem({
    slug: `${id}-engram`,
    workspace_path: workspace,
    system_root: memoryRoot,
    is_legacy_engram: true,
  });

  return {
    agentFile,
    agentBytes: fs.readFileSync(agentFile),
    profile,
    profileBytes: fs.readFileSync(profile),
    workspace,
    role,
    roleBytes: fs.readFileSync(role),
    memorySlug: `${id}-engram`,
  };
}

describe("agent_delete confirm lock", () => {
  it("is a no-change preview without confirm", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const file = writeAgentFile("scratch-a");
    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-a" }));
    expect(res.deleted).toBe(false);
    expect(res.requires_confirm).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("a WRONG confirm string is still a preview", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const file = writeAgentFile("scratch-b");
    for (const bad of ["scratch", "SCRATCH-B", "scratch-b ", "yes", true]) {
      const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-b", confirm: bad as any }));
      expect(res.deleted).toBe(false);
      expect(res.requires_confirm).toBe(true);
    }
    expect(fs.existsSync(file)).toBe(true);
  });

  it("preview enumerates channel bindings and cron jobs that will break", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    writeAgentFile("scratch-impact");
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      JSON.stringify(
        {
          agents: { list: [] },
          // Real binding shape: {agentId, match:{channel, accountId, peer}}.
          // This fixture used to carry an invented {channel, scope:{kind,id}}
          // shape, which is why the preview's matching reader looked correct
          // and printed the literal string "binding" against real config.
          bindings: [
            {
              type: "route",
              agentId: "scratch-impact",
              match: { channel: "telegram", accountId: "acct", peer: { kind: "direct", id: "123" } },
            },
            { type: "route", agentId: "someone-else", match: { channel: "whatsapp" } },
            {
              type: "delivery",
              sessionKey: "agent:scratch-impact:main",
              destination: { channel: "telegram", accountId: "acct", to: "123" },
            },
          ],
        },
        null,
        2,
      ),
    );
    fs.mkdirSync(path.join(stateDir, "cron"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "cron", "jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          { id: "j1", name: "hourly-digest", agentId: "scratch-impact" },
          { id: "j2", name: "other", agentId: "someone-else" },
        ],
      }),
    );

    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-impact" }));
    // Named routes, not a count of the string "binding".
    expect(res.breaks.channel_routes_removed).toEqual(["telegram/acct/123"]);
    // Pins were previously not reported at all: the reader filtered on an
    // `agentId` that a delivery binding does not carry.
    expect(res.breaks.delivery_pins_removed).toEqual(["agent:scratch-impact:main -> telegram/acct/123"]);
    expect(res.breaks.cron_jobs_blocked_until_repointed).toEqual(["hourly-digest"]);

    // reset config for later tests
    fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify({ agents: { list: [] } }, null, 2));
  });

  it("clears bindings through the tool, and a same-id recreation inherits nothing", async () => {
    // THE VERIFICATION BAR. Everything else asserts the rule or the wiring;
    // this drives the real tool and reads the config it actually persists.
    // The original defect was invisible to every unit test precisely because
    // none of them crossed from the tool into the config it writes.
    writeAgentFile("rebuilt");
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      JSON.stringify(
        {
          agents: { list: [] },
          bindings: [
            {
              type: "route",
              agentId: "rebuilt",
              match: { channel: "telegram", accountId: "acct" },
            },
            {
              type: "delivery",
              sessionKey: "agent:rebuilt:main",
              destination: { channel: "telegram", accountId: "acct", to: "555000123" },
            },
            { type: "route", agentId: "bystander", match: { channel: "slack" } },
          ],
        },
        null,
        2,
      ),
    );

    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "rebuilt", confirm: "rebuilt" }));
    expect(res.deleted).toBe(true);

    // What the teardown actually handed to the writer.
    const persisted = configRuntime.writeConfigFile.mock.calls.at(-1)?.[0] as {
      bindings?: unknown[];
    };
    const remaining = persisted?.bindings ?? [];

    // The deleted agent's route AND its delivery pin are gone.
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ agentId: "bystander" });

    // The half that proves the fix: recreate under the SAME id and nothing
    // re-attaches. Before this change the route and the pin both survived, so
    // a rebuilt agent silently inherited the old routing and, worse, the old
    // delivery destination — a pin has no dead state, it simply starts working
    // again for whoever holds the id now.
    const inherited = remaining.filter(
      (b: any) => b?.agentId === "rebuilt" || String(b?.sessionKey ?? "").startsWith("agent:rebuilt:"),
    );
    expect(inherited).toEqual([]);

    fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify({ agents: { list: [] } }, null, 2));
  });

  it("deletes registration (entry + file + tombstone + profile) when confirm matches exactly", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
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
      db.prepare("SELECT COUNT(*) AS count FROM agent_context_defaults WHERE agentId = ?").get("scratch-c"),
    ).toEqual({ count: 0 });
    // The teardown ran as steps and the defining one succeeded:
    expect(res.steps.find((s: any) => s.step === "registration_prune")?.ok).toBe(true);
    expect(configRuntime.writeConfigFile.mock.calls.at(-1)?.[1]?.agentFileDeleteIds).toEqual(["scratch-c"]);
  });

  it.each([
    [
      "central conflict",
      Object.assign(new Error("reload and retry"), {
        code: "CONFIG_WRITE_CONFLICT",
        persisted: false,
      }),
    ],
    ["central write failure", Object.assign(new Error("replace failed"), { code: "EIO" })],
  ])("keeps every registration and teardown surface unchanged on %s", async (_label, failure) => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const id = failure.code === "EIO" ? "scratch-write-fail" : "scratch-conflict";
    const fixture = await seedFailedDeleteFixture(id);
    configRuntime.writeError = failure;

    const result = parse(await createAgentDeleteTool().execute("t", { agentId: id, confirm: id }));

    expect(result).toMatchObject({ deleted: false, error: "registration_prune_failed" });
    expect(fs.readFileSync(fixture.agentFile)).toEqual(fixture.agentBytes);
    expect(fs.readFileSync(fixture.profile)).toEqual(fixture.profileBytes);
    expect(fs.existsSync(path.join(stateDir, "agents", id, ".deleted"))).toBe(false);
    expect(fs.readFileSync(fixture.role)).toEqual(fixture.roleBytes);
    expect(getDb().prepare("SELECT id, agentId FROM workspaces WHERE id = ?").get(`ws-${id}`)).toEqual({
      id: `ws-${id}`,
      agentId: id,
    });
    expect(getMemorySystem(fixture.memorySlug)).toBeTruthy();
  });

  it("keeps the canonical tombstone while the UI/RPC trash path removes agent data", async () => {
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const id = "scratch-ui-trash";
    const agentFile = writeAgentFile(id);
    const agentDir = path.dirname(agentFile);
    const profile = path.join(agentDir, "profile.json");
    const stateData = path.join(agentDir, "sessions", "session.jsonl");
    fs.writeFileSync(profile, `${JSON.stringify({ agentId: id, role: "worker" })}\n`);
    fs.mkdirSync(path.dirname(stateData), { recursive: true });
    fs.writeFileSync(stateData, "{}\n");
    const workspace = path.join(stateDir, "ws", id);
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "ROLE.md"), "# role\n");
    configRuntime.writeError = Object.assign(new Error("runtime refresh failed after commit"), {
      code: "CONFIG_RUNTIME_REFRESH_FAILED",
      persisted: true,
    });

    const report = await teardownAgentRegistration({
      agentId: id,
      agentEntry: { id, workspace },
      trashData: true,
    });

    expect(report.registrationRemoved).toBe(true);
    expect(report.softConfigWarning).toMatch(/refresh failed/iu);
    expect(report.steps.find((step) => step.step === "trash_data")).toMatchObject({ ok: true });
    expect(fs.existsSync(agentDir)).toBe(true);
    expect(fs.readFileSync(path.join(agentDir, ".deleted"), "utf8")).toBe("central-delete\n");
    expect(fs.existsSync(agentFile)).toBe(false);
    expect(fs.existsSync(profile)).toBe(false);
    expect(fs.existsSync(stateData)).toBe(false);
    expect(fs.existsSync(workspace)).toBe(false);

    const trashEntries = fs.readdirSync(path.join(stateDir, ".trash"));
    expect(trashEntries.some((entry) => entry.startsWith(`ws-${id}-`))).toBe(true);
    const stateTrash = trashEntries.find((entry) => entry.startsWith(`agent-${id}-`));
    expect(stateTrash).toBeTruthy();
    expect(fs.existsSync(path.join(stateDir, ".trash", stateTrash!, ".deleted"))).toBe(false);
  });

  it("says which cloud drives stayed connected, and why", async () => {
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const id = "scratch-drives";
    const fixture = await seedFailedDeleteFixture(id);
    const now = new Date().toISOString();
    const remote = getDb().prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, label, connectionRefId, connectionProjectId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const mount = getDb().prepare(
      "INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, createdAt) VALUES (?, ?, ?, ?, ?)",
    );
    remote.run("drive-ok", "drive-ok", "gdrive", "Reports", null, null, now);
    remote.run("drive-refused", "drive-refused", "dropbox", "Photos", null, null, now);
    remote.run("drive-project", "drive-project", "onedrive", "Team files", "connection-1", "project-1", now);
    // Mounted twice: it is one drive, disconnected once.
    mount.run("mount-ok-a", `ws-${id}`, "drive-ok", "/a", now);
    mount.run("mount-ok-b", `ws-${id}`, "drive-ok", "/b", now);
    mount.run("mount-refused", `ws-${id}`, "drive-refused", "/", now);
    mount.run("mount-project", `ws-${id}`, "drive-project", "/", now);
    mount.run("mount-gone", `ws-${id}`, "drive-gone", "/", now);
    syncRuntime.disconnect.mockImplementation(async ({ remoteId }: { remoteId: string }) => {
      if (remoteId === "drive-refused") {
        throw new Error("the drive's settings could not be changed");
      }
    });

    const report = await teardownAgentRegistration({
      agentId: id,
      agentEntry: { id, workspace: fixture.workspace },
      trashData: false,
    });

    expect(syncRuntime.disconnect.mock.calls.map(([params]) => params.remoteId)).toEqual(["drive-ok", "drive-refused"]);
    expect(report.steps.find((step) => step.step === "workspace_remotes")).toEqual({
      step: "workspace_remotes",
      ok: false,
      note:
        "still connected, the disconnect failed: Photos (dropbox): the drive's settings could not be changed. " +
        "left connected, they belong to a project: Team files (onedrive)",
    });
    // The agent is gone all the same.
    expect(report.registrationRemoved).toBe(true);
  });

  it("takes the agent's workspace rows through their one owner, mount points included, and no other agent's", async () => {
    // The same removal `agents.delete` uses (`forgetAgentWorkspaces`), so the
    // two deletes cannot drift: each row goes with its mount points and its
    // links, and the deletion is published, which the inline copy never did.
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const { subscribeDomainEvents } = await import("../../runtime/src/infra/domain-events/bus.js");
    const id = "scratch-ws-rows";
    const sibling = "scratch-ws-sibling";
    const fixture = await seedFailedDeleteFixture(id);
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT OR REPLACE INTO workspaces
           (id, slug, name, localPath, isDefault, createdAt, updatedAt, agentId, kind)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'agent')`,
      )
      .run(`ws-${sibling}`, `ws-${sibling}`, sibling, path.join(stateDir, "ws", sibling), now, now, sibling);
    getDb()
      .prepare(
        "INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
      .run(`mount-${id}`, `ws-${id}`, "remote-1", "/drive", now);
    const deleted: string[] = [];
    const unsubscribe = subscribeDomainEvents((event) => {
      if (event.type === "workspace.deleted") {
        deleted.push(String(event.entityId));
      }
    });

    try {
      const report = await teardownAgentRegistration({
        agentId: id,
        agentEntry: { id, workspace: fixture.workspace },
        trashData: false,
      });

      expect(report.steps.find((step) => step.step === "stored_workspace_rows")).toMatchObject({ ok: true });
      expect(getDb().prepare("SELECT id FROM workspaces WHERE agentId = ?").all(id)).toEqual([]);
      expect(getDb().prepare("SELECT id FROM workspace_mount_points WHERE workspaceId = ?").all(`ws-${id}`)).toEqual(
        [],
      );
      expect(deleted).toContain(`ws-${id}`);
      // THE CONTROL: another agent's row is untouched.
      expect(getDb().prepare("SELECT id FROM workspaces WHERE agentId = ?").all(sibling)).toEqual([
        { id: `ws-${sibling}` },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("continues independent post-commit cleanup when the plugin database cannot open", async () => {
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const id = "scratch-db-unavailable";
    const fixture = await seedFailedDeleteFixture(id);
    // Its entries in plugin-state.json, where the file is. This test used to
    // seed, and the teardown used to read, a path under extensions/ that the
    // file left when the plugin moved into core: the step reported ok and
    // removed nothing.
    const { pluginStateFilePath } = await import("../../runtime/src/agents/agent-record/plugin-state-file.js");
    const { pluginStateSectionsNaming, seedPluginStateRecord } =
      await import("../../runtime/src/agents/agent-record/stored-record.test-helpers.js");
    await seedPluginStateRecord(id);
    await seedPluginStateRecord("scratch-db-unavailable-sibling");
    expect(pluginStateSectionsNaming(id)).toHaveLength(5);
    // A profile somebody chose for it, in 1p.db, which is not the database
    // that cannot open: it goes all the same, or the next agent of this id
    // would be given it.
    const { readAgentProfileRow, recordChosenAgentProfile } =
      await import("../../runtime/src/agents/agent-profiles/store.js");
    await recordChosenAgentProfile({ agentId: id, profile: "coordinator" });
    expect(readAgentProfileRow(id)?.provenance).toBe("chosen");
    dbRuntime.openError = new Error("injected plugin database open failure");

    try {
      const report = await teardownAgentRegistration({
        agentId: id,
        agentEntry: { id, workspace: fixture.workspace },
        trashData: true,
      });
      expect(readAgentProfileRow(id)).toBeUndefined();

      expect(report.registrationRemoved).toBe(true);
      expect(report.steps.find((step) => step.step === "plugin_db_open")).toMatchObject({
        ok: false,
        note: expect.stringMatching(/database open failure/iu),
      });
      // The places in the database that cannot open fail by name; the ones in
      // 1p.db and in the files go all the same.
      const stored = Object.fromEntries(
        report.steps.filter((step) => step.step.startsWith("stored_")).map((step) => [step.step, step.ok]),
      );
      expect(stored).toEqual({
        stored_workspace_rows: false,
        stored_applied_updates: false,
        stored_tags: false,
        stored_project_links: true,
        stored_contact_card: false,
        stored_sandbox_suggestions: true,
        stored_legacy_context_defaults: false,
        stored_profile_row: true,
        // Files under the state dir, not the database that cannot open.
        stored_harness_homes: true,
        stored_harness_row: true,
        stored_ordinary_harness_computer_consent: true,
        stored_own_mcp_servers: true,
        stored_vault_harness_grants: true,
        stored_plugin_state: true,
        stored_exec_approvals: true,
        stored_card: true,
        stored_team_memberships: true,
        // routing.db, not the database that cannot open.
        stored_account_pool: true,
      });
      expect(report.steps.find((step) => step.step === "memory_space_registrations")).toMatchObject({ ok: false });
      expect(report.steps.find((step) => step.step === "trash_data")).toMatchObject({ ok: true });
      expect(fs.existsSync(fixture.profile)).toBe(false);
      expect(fs.existsSync(fixture.workspace)).toBe(false);
      expect(fs.existsSync(path.join(stateDir, "agents", id, ".deleted"))).toBe(true);
      expect(pluginStateSectionsNaming(id)).toEqual([]);
      // THE CONTROL: another agent's entries are untouched.
      expect(pluginStateSectionsNaming("scratch-db-unavailable-sibling")).toHaveLength(5);
      expect(fs.existsSync(pluginStateFilePath())).toBe(true);
      dbRuntime.openError = undefined;
      expect(getMemorySystem(fixture.memorySlug)).not.toBeNull();
    } finally {
      dbRuntime.openError = undefined;
    }
  });

  it("refuses a stale delete when the fresh locked entry became protected", async () => {
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const id = "scratch-stale-protected";
    const oldWorkspace = path.join(stateDir, "ws", `${id}-old`);
    const freshWorkspace = path.join(stateDir, "ws", `${id}-fresh`);
    const staleEntry = {
      id,
      name: id,
      workspace: oldWorkspace,
      sandbox: { mode: "off" },
      default: false,
    };
    writeAgentFile(id, staleEntry);
    fs.mkdirSync(oldWorkspace, { recursive: true });
    fs.writeFileSync(path.join(oldWorkspace, "reused.txt"), "unrelated owner\n");
    fs.mkdirSync(freshWorkspace, { recursive: true });
    fs.writeFileSync(path.join(freshWorkspace, "ROLE.md"), "# fresh protected agent\n");
    const agentFile = writeAgentFile(id, {
      workspace: freshWorkspace,
      sandbox: { mode: "all" },
      default: true,
    });
    const freshBytes = fs.readFileSync(agentFile);

    const report = await teardownAgentRegistration({
      agentId: id,
      agentEntry: staleEntry,
      trashData: true,
      deprovisionSandbox: true,
    });

    expect(report.registrationRemoved).toBe(false);
    expect(fs.readFileSync(agentFile)).toEqual(freshBytes);
    expect(fs.existsSync(path.join(stateDir, "agents", id, ".deleted"))).toBe(false);
    expect(fs.readFileSync(path.join(oldWorkspace, "reused.txt"), "utf8")).toBe("unrelated owner\n");
    expect(fs.readFileSync(path.join(freshWorkspace, "ROLE.md"), "utf8")).toBe("# fresh protected agent\n");
    expect(sandboxRuntime.deprovisionSandboxUser).not.toHaveBeenCalled();
  });

  it("uses the exact fresh predecessor for cleanup after a non-protected concurrent update", async () => {
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const id = "scratch-stale-updated";
    const oldWorkspace = path.join(stateDir, "ws", `${id}-old`);
    const freshWorkspace = path.join(stateDir, "ws", `${id}-fresh`);
    const staleEntry = {
      id,
      name: id,
      workspace: oldWorkspace,
      sandbox: { mode: "off" },
      default: false,
    };
    writeAgentFile(id, staleEntry);
    fs.mkdirSync(oldWorkspace, { recursive: true });
    fs.writeFileSync(path.join(oldWorkspace, "reused.txt"), "unrelated owner\n");
    fs.mkdirSync(freshWorkspace, { recursive: true });
    fs.writeFileSync(path.join(freshWorkspace, "ROLE.md"), "# fresh live agent\n");
    writeAgentFile(id, {
      workspace: freshWorkspace,
      sandbox: { mode: "all" },
      default: false,
    });

    const report = await teardownAgentRegistration({
      agentId: id,
      agentEntry: staleEntry,
      trashData: true,
      deprovisionSandbox: true,
    });

    expect(report.registrationRemoved).toBe(true);
    expect(fs.readFileSync(path.join(oldWorkspace, "reused.txt"), "utf8")).toBe("unrelated owner\n");
    expect(fs.existsSync(freshWorkspace)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "agents", id, ".deleted"))).toBe(true);
    expect(sandboxRuntime.deprovisionSandboxUser).toHaveBeenCalledTimes(1);
    expect(sandboxRuntime.deprovisionSandboxUser).toHaveBeenCalledWith(id);
  });

  it("skips sandbox deprovisioning for a mode-less sandbox block, agreeing with the shared classifier", async () => {
    // A sandbox block without an explicit `mode` (e.g. `sandbox: {}`) resolves
    // to `mode: "off"` in the runtime and is not active in `isActiveSandboxMode`,
    // so teardown agrees with every other reader and does not deprovision a jail.
    // The `{mode: "off"}` and `{mode: "all"}` cases above are the controls.
    const { teardownAgentRegistration } = await import("../../runtime/src/agents/registry/delete.js");
    const id = "scratch-legacy-block";
    const workspace = path.join(stateDir, "ws", id);
    const entry = { id, name: id, workspace, sandbox: {}, default: false };
    writeAgentFile(id, entry);
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "ROLE.md"), "# legacy block agent\n");

    const report = await teardownAgentRegistration({
      agentId: id,
      agentEntry: entry,
      trashData: true,
      deprovisionSandbox: true,
    });

    expect(report.registrationRemoved).toBe(true);
    expect(sandboxRuntime.deprovisionSandboxUser).not.toHaveBeenCalled();
  });

  it("unregisters Memory Spaces owned by or living inside the deleted agent's workspace", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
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

  // A Space's Fold project went with its row only for the WORKSPACE corpus
  // (step 2). The Memory Space step dropped the row and left the project on
  // the Fold server, where no registry row could reach it again: eight such
  // orphans on mai from one day's readings (2026-09-04), and a re-forged
  // agent's next attach created a twin over the same root.
  /**
   * A Space the instance made its own index for, as its attach records
   * (private-repo memory-space-providers section 10): only that index is
   * ever deleted with it.
   */
  async function madeItsIndex(row: { memory_id: string; fold_project_id: string | null }): Promise<void> {
    const { recordMemorySpaceIndexMade } = await import("../../runtime/src/memory-space-registry/index-made.js");
    recordMemorySpaceIndexMade(row.memory_id, row.fold_project_id ?? "");
  }

  function seedSpace(
    root: string,
    slug: string,
    workspace: string,
    binding?: { fold_project: string; fold_project_id: string },
  ) {
    fs.mkdirSync(path.join(root, "system"), { recursive: true });
    for (const file of ["README.md", "READ.md", "WRITE.md"]) {
      fs.writeFileSync(path.join(root, file), `# ${file}\n`);
    }
    fs.writeFileSync(
      path.join(root, "system", "access.json"),
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true } } }),
    );
    return { slug, workspace_path: workspace, system_root: root, is_legacy_engram: true, ...(binding ?? {}) };
  }

  it("keeps the Fold project of a Space it unregisters when the instance did not make it: the Space was bound to it", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    foldRuntime.configured = true;
    foldRuntime.client.deleteProject.mockResolvedValue(undefined);
    writeAgentFile("scratch-bound");
    const ws = path.join(stateDir, "ws", "scratch-bound");
    // Bound to a project someone else made, which carries the very slug the
    // instance would give one it made for this Space: never recorded as the
    // instance's, whether registered once or again.
    const bound = seedSpace(path.join(ws, "fold"), "scratch-bound-engram", ws, {
      fold_project: "scratch-bound-engram-mem",
      fold_project_id: "fp-theirs",
    });
    registerMemorySystem(bound);
    registerMemorySystem(bound);

    const res = parse(
      await createAgentDeleteTool().execute("t", { agentId: "scratch-bound", confirm: "scratch-bound" }),
    );

    expect(res.deleted).toBe(true);
    expect(foldRuntime.client.deleteProject).not.toHaveBeenCalled();
    expect(getMemorySystem("scratch-bound-engram")).toBeNull();
    const step = res.steps.find((s: any) => s.step === "memory_space_registrations");
    expect(step?.note).toContain("scratch-bound-engram (fold project kept: not made by this instance)");
  });

  it("deletes the Fold project of a Space it unregisters, and keeps one another row still claims", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { getSource, upsertSource } = await import("../../runtime/src/context-sources/service.js");
    foldRuntime.configured = true;
    foldRuntime.client.deleteProject.mockResolvedValue(undefined);
    // The catalogue rows the context-source sync would have discovered for
    // both projects (F11). The one whose project this teardown deletes must go
    // with it; the one whose project is kept must not be touched.
    for (const [slug, projectId] of [
      ["scratch-fold-engram", "fp-own"],
      ["keeper-corpus", "fp-shared"],
    ] as const) {
      upsertSource({
        id: `fold:${slug}`,
        type: "fold",
        name: slug,
        config: { slug, projectId, url: "http://fold.test.invalid:3030", tokenVar: "FOLD_TOKEN" },
      });
    }
    writeAgentFile("scratch-fold");
    const ws = path.join(stateDir, "ws", "scratch-fold");
    // The agent's own Space, bound to its own project.
    await madeItsIndex(
      registerMemorySystem(
        seedSpace(path.join(ws, "fold"), "scratch-fold-engram", ws, {
          fold_project: "scratch-fold-engram",
          fold_project_id: "fp-own",
        }),
      ),
    );
    // A second Space inside the workspace whose project another Space, outside
    // the workspace, is bound to as well (the 0.2.2 shared-binding shape):
    // someone else's index, kept.
    registerMemorySystem(
      seedSpace(path.join(ws, "memories", "shared-notes"), "scratch-fold-shared", ws, {
        fold_project: "keeper-corpus",
        fold_project_id: "fp-shared",
      }),
    );
    const keeperWs = path.join(stateDir, "ws", "keeper-fold");
    registerMemorySystem(
      seedSpace(path.join(keeperWs, "fold"), "keeper-fold-engram", keeperWs, {
        fold_project: "keeper-corpus",
        fold_project_id: "fp-shared",
      }),
    );

    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-fold", confirm: "scratch-fold" }));

    expect(res.deleted).toBe(true);
    expect(foldRuntime.client.deleteProject).toHaveBeenCalledTimes(1);
    expect(foldRuntime.client.deleteProject).toHaveBeenCalledWith("fp-own");
    expect(getMemorySystem("scratch-fold-engram")).toBeNull();
    expect(getMemorySystem("scratch-fold-shared")).toBeNull();
    expect(getMemorySystem("keeper-fold-engram")?.fold_project_id).toBe("fp-shared");
    const step = res.steps.find((s: any) => s.step === "memory_space_registrations");
    expect(step?.ok).toBe(true);
    expect(step?.note).toContain("scratch-fold-engram (fold project deleted)");
    expect(step?.note).toContain(
      "scratch-fold-shared (fold project kept: shared with memory-system:keeper-fold-engram)",
    );
    // The deleted project's catalogue row goes with it, so the next
    // availability sweep has no orphan to report; the kept project's row is
    // untouched, which is also the control that the reader still finds rows.
    expect(getSource("fold:scratch-fold-engram")).toBeNull();
    expect(getSource("fold:keeper-corpus")).toBeTruthy();
  });

  // The other half of the same defect (mai, 2026-09-04). Teardown deletes a
  // Fold project in two places, and F11 fixed one: step 2 deletes the agent's
  // WORKSPACE-CORPUS project through `foldDetach`, which took the project and
  // left the `fold_sources` row pointing at it. That row is held back from the
  // availability sweep only while a `workspaces` row still carries the project
  // id, so the protection lapsed when the same teardown dropped that row --
  // and `agent_delete mtest189-helper` left `fold:mtest189-helper` behind with
  // its fold step reporting ok. Both projects and BOTH rows now go.
  it("takes the catalogue row of both Fold projects it deletes: the workspace corpus and the Space", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { getSource, upsertSource } = await import("../../runtime/src/context-sources/service.js");
    foldRuntime.configured = true;
    foldRuntime.client.deleteProject.mockResolvedValue(undefined);
    writeAgentFile("scratch-both");
    const ws = path.join(stateDir, "ws", "scratch-both");
    fs.mkdirSync(ws, { recursive: true });

    // The agent workspace as `foldAttach` leaves it: a corpus project slugged
    // by the workspace/agent id, indexing <workspace>/fold.
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO workspaces
         (id, slug, name, localPath, isDefault, createdAt, updatedAt, agentId, kind, foldProjectId, foldSubdir)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'agent', ?, 'fold')`,
    ).run("ws-scratch-both", "scratch-both", "scratch-both", ws, now, now, "scratch-both", "fp-corpus");
    foldRuntime.client.getProject.mockImplementation(async (id: string) => ({
      id,
      root_path: id === "fp-corpus" ? path.join(ws, "fold") : path.join(ws, "memories", "scratch-both-mem"),
    }));

    // Its primary Space, bound to a project of its own.
    await madeItsIndex(
      registerMemorySystem(
        seedSpace(path.join(ws, "memories", "scratch-both-mem"), "scratch-both-mem", ws, {
          fold_project: "scratch-both-mem",
          fold_project_id: "fp-space",
        }),
      ),
    );

    // What the catalogue sync discovered for each, plus a row neither delete
    // touches -- the control that the reader still finds rows afterwards.
    for (const [slug, projectId] of [
      ["scratch-both", "fp-corpus"],
      ["scratch-both-mem", "fp-space"],
      ["unrelated-corpus", "fp-unrelated"],
    ] as const) {
      upsertSource({
        id: `fold:${slug}`,
        type: "fold",
        name: slug,
        config: { slug, projectId, url: "http://fold.test.invalid:3030", tokenVar: "FOLD_TOKEN" },
      });
    }

    const res = parse(await createAgentDeleteTool().execute("t", { agentId: "scratch-both", confirm: "scratch-both" }));

    expect(res.deleted).toBe(true);
    const deleted = foldRuntime.client.deleteProject.mock.calls.map((call: any[]) => call[0]);
    expect(deleted).toEqual(["fp-corpus", "fp-space"]);
    expect(getSource("fold:scratch-both")).toBeNull();
    expect(getSource("fold:scratch-both-mem")).toBeNull();
    // And the step says which, instead of the bare `ok` that made a teardown
    // leaving a project behind indistinguishable from a clean one.
    const detach = res.steps.find((s: any) => s.step === "fold_detach");
    expect(detach?.ok).toBe(true);
    expect(detach?.note).toBe("ws-scratch-both (fold project deleted)");
  });

  it("says so when Fold will not release the workspace corpus project, and keeps its row", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { getSource, upsertSource } = await import("../../runtime/src/context-sources/service.js");
    foldRuntime.configured = true;
    foldRuntime.client.deleteProject.mockRejectedValue(new Error("Fold API error (503): maintenance"));
    writeAgentFile("scratch-corpus-down");
    const ws = path.join(stateDir, "ws", "scratch-corpus-down");
    fs.mkdirSync(ws, { recursive: true });
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO workspaces
         (id, slug, name, localPath, isDefault, createdAt, updatedAt, agentId, kind, foldProjectId, foldSubdir)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'agent', ?, 'fold')`,
    ).run(
      "ws-scratch-corpus-down",
      "scratch-corpus-down",
      "scratch-corpus-down",
      ws,
      now,
      now,
      "scratch-corpus-down",
      "fp-corpus-down",
    );
    foldRuntime.client.getProject.mockResolvedValue({ id: "fp-corpus-down", root_path: path.join(ws, "fold") });
    upsertSource({
      id: "fold:scratch-corpus-down",
      type: "fold",
      name: "scratch-corpus-down",
      config: {
        slug: "scratch-corpus-down",
        projectId: "fp-corpus-down",
        url: "http://fold.test.invalid:3030",
        tokenVar: "FOLD_TOKEN",
      },
    });

    const res = parse(
      await createAgentDeleteTool().execute("t", { agentId: "scratch-corpus-down", confirm: "scratch-corpus-down" }),
    );

    // Never a failed teardown: the agent goes, and the note carries the loss.
    expect(res.deleted).toBe(true);
    const detach = res.steps.find((s: any) => s.step === "fold_detach");
    expect(detach?.ok).toBe(true);
    expect(detach?.note).toBe("ws-scratch-corpus-down (fold project kept: Fold API error (503): maintenance)");
    // The project survived, so the row still describes something real.
    expect(getSource("fold:scratch-corpus-down")).toBeTruthy();
  });

  it("a Fold project Fold will not release does not fail the teardown, and the step says so", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    foldRuntime.configured = true;
    foldRuntime.client.deleteProject.mockRejectedValue(new Error("Fold API error (503): maintenance"));
    writeAgentFile("scratch-fold-down");
    const ws = path.join(stateDir, "ws", "scratch-fold-down");
    await madeItsIndex(
      registerMemorySystem(
        seedSpace(path.join(ws, "fold"), "scratch-fold-down-engram", ws, {
          fold_project: "scratch-fold-down-engram",
          fold_project_id: "fp-down",
        }),
      ),
    );

    const res = parse(
      await createAgentDeleteTool().execute("t", { agentId: "scratch-fold-down", confirm: "scratch-fold-down" }),
    );

    // The row still goes: a Space nothing can reach is worse than an orphan
    // project the heal sweep will report.
    expect(res.deleted).toBe(true);
    expect(getMemorySystem("scratch-fold-down-engram")).toBeNull();
    const step = res.steps.find((s: any) => s.step === "memory_space_registrations");
    expect(step?.ok).toBe(true);
    expect(step?.note).toContain("scratch-fold-down-engram (fold project kept: Fold API error (503): maintenance)");
  });

  it("does not reach for Fold when the Space it unregisters has no project", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    foldRuntime.configured = true;
    writeAgentFile("scratch-fold-none");
    const ws = path.join(stateDir, "ws", "scratch-fold-none");
    registerMemorySystem(seedSpace(path.join(ws, "fold"), "scratch-fold-none-engram", ws));

    const res = parse(
      await createAgentDeleteTool().execute("t", { agentId: "scratch-fold-none", confirm: "scratch-fold-none" }),
    );

    expect(res.deleted).toBe(true);
    expect(foldRuntime.client.deleteProject).not.toHaveBeenCalled();
    expect(res.steps.find((s: any) => s.step === "memory_space_registrations")?.note).toBe(
      "unregistered scratch-fold-none-engram",
    );
  });

  it("refuses main, system agents, core agents, and the default agent even with confirm", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const tool = createAgentDeleteTool();

    const main = parse(await tool.execute("t", { agentId: "main", confirm: "main" }));
    expect(main.error).toBe("protected_agent");

    // The system agents answer in the one code every delete path uses.
    for (const agentId of ["coordinator", "passthrough", "flowdown-compiler", "engram"]) {
      const system = parse(await tool.execute("t", { agentId, confirm: agentId }));
      expect(system.error, agentId).toBe("protected_system_agent");
    }

    // The generic worker is core-provisioned but not a system agent.
    const core = parse(await tool.execute("t", { agentId: "general", confirm: "general" }));
    expect(core.error).toBe("core_agent");

    const file = writeAgentFile("scratch-default", { default: true });
    const dflt = parse(await tool.execute("t", { agentId: "scratch-default", confirm: "scratch-default" }));
    expect(dflt.error).toBe("protected_agent");
    expect(fs.existsSync(file)).toBe(true);
  });

  it("returns not_found for unknown agents", async () => {
    const { createAgentDeleteTool } = await import("../../runtime/src/agents/tools/agent-delete-tool.js");
    const res = parse(
      await createAgentDeleteTool().execute("t", {
        agentId: "no-such-agent",
        confirm: "no-such-agent",
      }),
    );
    expect(res.error).toBe("not_found");
  });
});
