import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CHUNK 13 PIN -- an agent create or delete must not rewrite openclaw.json when
 * it has not changed openclaw.json.
 *
 * On mai the gateway runs files-only: an agent's registration lives in
 * `agents/<id>/agent.json`, and the root document has no `agents.list` to edit.
 * Both operations still went through the config write transaction, so both
 * produced a `Config overwrite` line and rotated `.bak` -- and the new file
 * differed from its backup only in `meta.lastTouchedAt` and
 * `meta.lastTouchedVersion`. Every create and delete therefore burned a
 * generation of real backup history to record that nothing had happened
 * (verify-36).
 *
 * The write path is `mutateConfigFile` -> `writeConfigFile` (config/io.ts), and
 * these tests run BOTH for real. Only the surrounding subsystems are doubled:
 * doubling the config layer here would test the double.
 */

const mocks = vi.hoisted(() => ({
  teardown: vi.fn(),
}));

vi.mock("../../easyclaw/src/agents/registry/agent-workspace-bootstrap.js", () => ({
  bootstrapAgentWorkspace: vi.fn(async () => ({ filesWritten: [] })),
}));
vi.mock("../../easyclaw/src/agents/registry/provision.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  WORKER_PLUGIN_TOOLS: [],
}));
vi.mock("../../easyclaw/src/agents/agent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeAgentProfile: vi.fn(async () => {}),
  clearAgentProfileCache: vi.fn(),
}));
vi.mock("../../easyclaw/src/agents/registry/preload-skills.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  persistPreloadSkills: vi.fn(async () => {}),
}));
vi.mock("../../easyclaw/src/agents/sandbox/ownership.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentOwner: vi.fn(async () => {}),
}));
vi.mock("../../easyclaw/src/workspaces/manager.js", () => ({
  workspaceFindByLocalPath: vi.fn(async () => null),
  ensureNamedWorkspaceForLocalPath: vi.fn(async () => ({ id: "ws-noop", isDefault: true })),
}));
vi.mock("../../easyclaw/src/easy-db/orchestration-store.js", () => ({
  getOrchestrationDb: () => ({ prepare: () => ({ run: vi.fn(), all: () => [], get: () => undefined }) }),
}));
vi.mock("../../easyclaw/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteLinksForEntity: vi.fn(),
  resolveCreationProjectIds: () => [],
}));
vi.mock("../../easyclaw/src/projects/entity-links.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureProjectEntityLinked: vi.fn(),
}));
vi.mock("../../easyclaw/src/agents/tools/policy/agent-groups.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveTools: () => ({ profile: "minimal" }),
}));

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

function configPath() {
  return path.join(stateDir, "openclaw.json");
}

/** mtime AND sha: a rewrite of identical bytes still moves the mtime. */
function fingerprint() {
  const stat = fs.statSync(configPath());
  return {
    mtimeMs: stat.mtimeMs,
    sha: require("node:crypto")
      .createHash("sha256")
      .update(fs.readFileSync(configPath()))
      .digest("hex"),
  };
}

function backupFingerprint() {
  const backup = `${configPath()}.bak`;
  return fs.existsSync(backup) ? fs.readFileSync(backup).toString("utf8") : null;
}

/**
 * A deployed config always has an `agents` key. That matters: the create
 * mutator does `fresh.agents ??= {}` before pushing, and in files-only mode the
 * list is stripped back out on the way to disk -- leaving `agents: {}` behind.
 * On a config that had no `agents` at all that IS a real content change, and it
 * is written once. Seeding without it would make these tests measure that
 * one-off accretion rather than the steady state they are about.
 */
function seedConfig(withList: boolean) {
  const config: Record<string, unknown> = {
    meta: { lastTouchedVersion: "0.0.0", lastTouchedAt: "2026-01-01T00:00:00.000Z" },
    agents: withList ? { list: [] } : {},
  };
  fs.writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
}

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lifecycle-noop-"));
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_AGENT_FILES", "HOME"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.HOME = stateDir;
  delete process.env.OPENCLAW_CONFIG_PATH;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.teardown.mockReset();
  fs.rmSync(path.join(stateDir, "agents"), { recursive: true, force: true });
  fs.rmSync(`${configPath()}.bak`, { force: true });
});

async function createAgent(id: string) {
  const { createAgentCreateTool } = await import("../../easyclaw/src/agents/registry/create.js");
  const result = await createAgentCreateTool().execute("call", {
    agentId: id,
    name: id,
    domain: "general",
  });
  return JSON.parse((result.content[0] as { text: string }).text);
}

describe("agent create and delete against an unchanged root document", () => {
  it("files-only: a create writes agent.json and leaves openclaw.json untouched", async () => {
    process.env.OPENCLAW_AGENT_FILES = "only";
    seedConfig(false);
    const before = fingerprint();
    await new Promise((resolve) => setTimeout(resolve, 12));

    const created = await createAgent("noop-create");
    expect(created).toMatchObject({ created: true });

    // The registration really did land -- otherwise "nothing was written" is
    // trivially true and this test proves nothing.
    expect(fs.existsSync(path.join(stateDir, "agents", "noop-create", "agent.json"))).toBe(true);

    const after = fingerprint();
    expect(after.sha).toBe(before.sha);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(backupFingerprint()).toBeNull();
  });

  it("files-only: a delete removes agent.json and leaves openclaw.json untouched", async () => {
    process.env.OPENCLAW_AGENT_FILES = "only";
    seedConfig(false);
    await createAgent("noop-delete");
    const agentFile = path.join(stateDir, "agents", "noop-delete", "agent.json");
    expect(fs.existsSync(agentFile)).toBe(true);
    fs.rmSync(`${configPath()}.bak`, { force: true });

    const before = fingerprint();
    await new Promise((resolve) => setTimeout(resolve, 12));

    const { teardownAgentRegistration } = await import(
      "../../easyclaw/src/agents/registry/delete.js"
    );
    await teardownAgentRegistration({
      agentId: "noop-delete",
      agentEntry: { id: "noop-delete" },
    });

    expect(fs.existsSync(agentFile)).toBe(false);
    const after = fingerprint();
    expect(after.sha).toBe(before.sha);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(backupFingerprint()).toBeNull();
  });

  it("files-only: the meta stamp does not advance either", async () => {
    // The stamp is what made every no-op look like a write. If it advanced, the
    // bytes would differ and the two pins above would already have failed --
    // but assert it directly, because a future change could suppress the write
    // while still stamping, and then the NEXT real write would carry a
    // revision that never corresponded to anything on disk.
    process.env.OPENCLAW_AGENT_FILES = "only";
    seedConfig(false);
    await createAgent("noop-stamp");
    const meta = JSON.parse(fs.readFileSync(configPath(), "utf8")).meta;
    expect(meta.lastTouchedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("files-only: a root document that really changes is still written", async () => {
    // CONTROL for the files-only path itself: the skip must key on content, not
    // on the mode. A config with no `agents` key gains one on the first create.
    process.env.OPENCLAW_AGENT_FILES = "only";
    fs.writeFileSync(
      configPath(),
      `${JSON.stringify({ meta: { lastTouchedVersion: "0.0.0", lastTouchedAt: "2026-01-01T00:00:00.000Z" } }, null, 2)}\n`,
    );
    const before = fingerprint();
    await new Promise((resolve) => setTimeout(resolve, 12));

    await createAgent("accretes-agents-key");

    const after = fingerprint();
    expect(after.sha).not.toBe(before.sha);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf8")).agents).toEqual({});
  });

  it("CONTROL -- list mode: the same create DOES write openclaw.json", async () => {
    // Without this the pins above would pass just as well against a config
    // layer that had stopped writing altogether.
    process.env.OPENCLAW_AGENT_FILES = "";
    seedConfig(true);
    const before = fingerprint();
    await new Promise((resolve) => setTimeout(resolve, 12));

    await createAgent("list-mode-create");

    const after = fingerprint();
    expect(after.sha).not.toBe(before.sha);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf8")).agents.list).toHaveLength(1);
    // And a real write still rotates the backup.
    expect(backupFingerprint()).not.toBeNull();
  });
});
