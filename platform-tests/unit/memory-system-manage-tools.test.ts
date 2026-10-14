import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const coordinator = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../../runtime/src/engram/coordinator-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readCoordinatedMemorySettings: coordinator.read,
  writeCoordinatedMemorySettings: coordinator.write,
  deleteCoordinatedMemory: coordinator.remove,
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { getMemorySystem, registerMemorySystem } from "../../runtime/src/knowledge/memory-systems.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import {
  createMemorySystemDeleteTool,
  createMemorySystemRegisterTool,
  createMemorySystemSettingsGetTool,
  createMemorySystemSettingsSetTool,
  createMemorySystemUpdateAccessTool,
} from "../../runtime/src/knowledge/memory-system-manage.js";

/**
 * Seven of the eleven Memory Space management tools had no test naming them.
 * These cover the four that carry their own logic rather than forwarding to
 * Fold: the settings pair, the legacy access maintenance, and registration of
 * an existing directory. Written before the module moves to the runtime.
 *
 * The Fold trio (attach, relocate, rescan) is deliberately left to the suites
 * that own the Fold manager: at this layer they are argument checks over a
 * delegation, and a double of the Fold client here would pin the double.
 */
let directory: string;

const SETTINGS = {
  sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 },
  memory_write_skill: "memory-style-agent-history",
  zones: [{ path: "inbox", policy: "curated" }],
  space_kind: "shared",
  owner_agent_id: null,
};

function access(over: Record<string, unknown> = {}) {
  return {
    audience: "internal",
    owners: ["main"],
    agents: { "*": { r: true, w: false, s: true } },
    ...over,
  };
}

function writeSystem(
  slug: string,
  accessJson: Record<string, unknown> = access(),
  root = path.join(directory, "ws", "memories", slug),
): string {
  fs.mkdirSync(path.join(root, "system"), { recursive: true });
  fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), "# S\n\nPurpose line.\n");
  fs.writeFileSync(path.join(root, "READ.md"), "read\n");
  fs.writeFileSync(path.join(root, "WRITE.md"), "write\n");
  fs.writeFileSync(path.join(root, "system", "access.json"), JSON.stringify(accessJson));
  return root;
}

function register(slug: string, accessJson?: Record<string, unknown>): string {
  const root = writeSystem(slug, accessJson);
  registerMemorySystem({ slug, workspace_path: path.join(directory, "ws"), system_root: root });
  return root;
}

/**
 * These tools return a plain object, not the content-block envelope the
 * workspace tools use: { status: "ok" | "error", ... }. Same family of tools,
 * two result shapes -- worth knowing before asserting on one.
 */
function payload<T = Record<string, unknown>>(result: unknown): T {
  return result as T;
}

beforeEach(async () => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "memory-manage-")));
  setDbPathForTests(path.join(directory, "orchestration.db"));
  coordinator.read.mockResolvedValue(structuredClone(SETTINGS));
  coordinator.write.mockImplementation(async (_slug: string, next: unknown) => next);
  coordinator.remove.mockImplementation(async (slug: string) => ({
    slug,
    memorySettingsDeleted: true,
    queueItemSettled: false,
    cancelledRunId: null,
  }));
  // The shared Memory systems workspace the Spaces below live in.
  await workspaceCreate({ name: "Memory systems", localPath: path.join(directory, "ws"), projectLinkMode: "owner-managed" });
});

afterEach(() => {
  vi.clearAllMocks();
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("memory_system_settings_get", () => {
  it("reads the coordinator's settings and says where the Space lives", async () => {
    const root = register("kb");
    const out = payload<{ settings: unknown; system_root: string }>(
      await createMemorySystemSettingsGetTool().execute("1", { slug: "kb" }),
    );
    expect(out.settings).toEqual(SETTINGS);
    expect(out.system_root).toBe(root);
    // The cadence is the coordinator's, not the contract file's.
    expect(coordinator.read).toHaveBeenCalledWith("kb");
  });

  it("refuses a missing slug and an unknown one, differently", async () => {
    expect(payload<{ error: string }>(await createMemorySystemSettingsGetTool().execute("1", {})).error)
      .toBe("invalid_slug");
    expect(payload<{ error: string }>(
      await createMemorySystemSettingsGetTool().execute("1", { slug: "nope" }),
    ).error).toBe("not_found");
  });
});

describe("memory_system_settings_set", () => {
  it("is a partial update: omitted fields keep their current values", async () => {
    register("kb");
    await createMemorySystemSettingsSetTool().execute("1", { slug: "kb", threshold_files: 3 });

    const [, written] = coordinator.write.mock.calls[0]!;
    expect(written.sleep.threshold_files).toBe(3);
    // Untouched, and read back from the coordinator rather than defaulted --
    // a set that reset the other two would silently re-enable a Space an
    // operator had turned off.
    expect(written.sleep.threshold_minutes).toBe(60);
    expect(written.sleep.enabled).toBe(true);
  });

  it("preserves the contract metadata it does not own", async () => {
    register("kb");
    await createMemorySystemSettingsSetTool().execute("1", { slug: "kb", enabled: false });

    const [, written] = coordinator.write.mock.calls[0]!;
    expect(written.sleep.enabled).toBe(false);
    // This tool does not edit zones, and a settings-only write must not
    // rewrite them or the ownership metadata beside them.
    expect(written.zones).toEqual(SETTINGS.zones);
    expect(written.space_kind).toBe("shared");
    expect(written.memory_write_skill).toBe("memory-style-agent-history");
  });

  it("floors the thresholds at 1 rather than accepting zero or a fraction", async () => {
    register("kb");
    await createMemorySystemSettingsSetTool().execute("1", {
      slug: "kb", threshold_files: 0, threshold_minutes: 2.7,
    });
    const [, written] = coordinator.write.mock.calls[0]!;
    // A zero threshold would make every inbox check eligible, so the clamp is
    // load-bearing rather than cosmetic.
    expect(written.sleep.threshold_files).toBe(1);
    expect(written.sleep.threshold_minutes).toBe(2);
  });

  it("writes nothing for an unknown Space", async () => {
    const out = payload<{ error: string }>(
      await createMemorySystemSettingsSetTool().execute("1", { slug: "nope", enabled: false }),
    );
    expect(out.error).toBe("not_found");
    expect(coordinator.write).not.toHaveBeenCalled();
    // Control: the same call against a registered Space does write, so the
    // assertion above is the refusal and not an inert double.
    register("kb");
    await createMemorySystemSettingsSetTool().execute("2", { slug: "kb", enabled: false });
    expect(coordinator.write).toHaveBeenCalledTimes(1);
  });
});

describe("memory_system_update_access", () => {
  it("maintains an existing legacy row", async () => {
    register("kb", access({ agents: { "*": { r: true, w: false, s: true }, "worker-a": { r: true, w: false, s: true } } }));
    const out = payload<{ status?: string; error?: string; system?: { access_json: { agents: Record<string, unknown> } } }>(
      await createMemorySystemUpdateAccessTool().execute("1", {
        slug: "kb",
        access: access({ agents: { "*": { r: true, w: false, s: true }, "worker-a": { r: false, w: false, s: false } } }),
        actor: "operator",
      }),
    );
    expect(out.error).toBeUndefined();
    expect(out.system?.access_json.agents["worker-a"]).toMatchObject({ r: false });
  });

  it("cannot ADD a named agent row, which is the whole point of the tool's limits", async () => {
    register("kb");
    const out = payload<{ error: string; message: string }>(
      await createMemorySystemUpdateAccessTool().execute("1", {
        slug: "kb",
        access: access({ agents: { "*": { r: true, w: false, s: true }, "newcomer": { r: true, w: false, s: true } } }),
      }),
    );
    // Read/search scope comes from project or global connections now; letting
    // this tool mint a named row would be a second, unreviewed way in.
    expect(out.error).toBeTruthy();
    expect(out.error).not.toBe("update_failed");
  });

  it("rejects an access object the canonical parser refuses", async () => {
    register("kb");
    const out = payload<{ error: string }>(
      await createMemorySystemUpdateAccessTool().execute("1", {
        slug: "kb",
        access: { audience: "internal", owners: ["main"] },
      }),
    );
    expect(out.error).toBe("invalid_access");
  });

  it("refuses a missing slug, a missing access object and an unknown Space", async () => {
    const tool = createMemorySystemUpdateAccessTool();
    expect(payload<{ error: string }>(await tool.execute("1", { access: access() })).error).toBe("invalid_slug");
    expect(payload<{ error: string }>(await tool.execute("1", { slug: "kb" })).error).toBe("invalid_access");
    expect(payload<{ error: string }>(await tool.execute("1", { slug: "nope", access: access() })).error)
      .toBe("not_found");
  });
});

describe("memory_system_register", () => {
  it("brings an existing directory into the registry without scaffolding it", async () => {
    const root = writeSystem("hand-written");
    const out = payload<{ error?: string; slug?: string; system_root?: string; row?: unknown }>(
      await createMemorySystemRegisterTool().execute("1", {
        slug: "hand-written",
        system_root: root,
        workspace_path: path.join(directory, "ws"),
      }),
    );
    expect(out.error).toBeUndefined();
    // Note the shape: this tool answers with `slug`/`row`, while
    // update_access answers with `system`. Two neighbours, two result keys.
    expect(out.slug).toBe("hand-written");
    expect(out.system_root).toBe(root);
    expect(out.row).toBeDefined();
    // Registration only: the files were already there and are untouched.
    expect(fs.readFileSync(path.join(root, "READ.md"), "utf8")).toBe("read\n");
  });

  it("refuses a directory that is missing its contract files", async () => {
    const bare = path.join(directory, "bare");
    fs.mkdirSync(bare, { recursive: true });
    const out = payload<{ error: string }>(
      await createMemorySystemRegisterTool().execute("1", {
        slug: "bare", system_root: bare, workspace_path: path.join(directory, "ws"),
      }),
    );
    expect(out.error).toBeTruthy();
  });
});

/**
 * Where a memory system may live, when an agent registers one or trashes one.
 * `memory_system_delete` with `trash` moves the whole root folder into its
 * workspace's trash, so the root must be a folder of the workspace it is
 * registered under, the most specific one that holds it, and never an agent's
 * whole workspace, another workspace's root, the gateway's state folder or
 * config home, or a protected store. A root the check refuses is not moved.
 */
describe("where a memory system may live", () => {
  const ws = () => path.join(directory, "ws");

  async function agentWorkspace(agentId: string): Promise<string> {
    const localPath = path.join(directory, `${agentId}-ws`);
    await workspaceCreate({ name: `${agentId} workspace`, localPath, agentId, projectLinkMode: "owner-managed" });
    return localPath;
  }

  async function registerWith(slug: string, workspacePath: string, systemRoot: string) {
    return payload<{ status: string; error?: string; message?: string }>(
      await createMemorySystemRegisterTool().execute("1", {
        slug,
        workspace_path: workspacePath,
        system_root: systemRoot,
      }),
    );
  }

  it("refuses another agent's Space registered under a different workspace", async () => {
    const theirs = writeSystem("lena-mem", access(), path.join(await agentWorkspace("lena"), "memory"));

    const out = await registerWith("grab", ws(), theirs);

    expect(out).toMatchObject({ status: "error", error: "invalid_system_root" });
    expect(getMemorySystem("grab")).toBeNull();
  });

  it("refuses an agent's whole workspace, a folder of no workspace, and one that holds another workspace", async () => {
    const lena = await agentWorkspace("lena");
    writeSystem("whole", access(), lena);
    const loose = writeSystem("loose", access(), path.join(directory, "elsewhere", "loose"));
    const holder = writeSystem("holder", access(), path.join(ws(), "memories", "holder"));
    await workspaceCreate({
      name: "Nested",
      localPath: path.join(holder, "nested"),
      projectLinkMode: "owner-managed",
    });

    expect(await registerWith("whole", lena, lena)).toMatchObject({ error: "invalid_system_root" });
    expect(await registerWith("loose", path.join(directory, "elsewhere"), loose)).toMatchObject({
      error: "invalid_system_root",
    });
    expect(await registerWith("holder", ws(), holder)).toMatchObject({ error: "invalid_system_root" });
  });

  it("refuses a root that holds the gateway's state folder", async () => {
    const root = writeSystem("stateful", access(), path.join(ws(), "memories", "stateful"));
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "gateway-state");
    try {
      expect(await registerWith("stateful", ws(), root)).toMatchObject({ error: "invalid_system_root" });
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    }
  });

  it("does not trash a registered root that fails the check, and leaves it registered", async () => {
    const theirs = writeSystem("lena-mem", access(), path.join(await agentWorkspace("lena"), "memory"));
    // A row written past the tool (an older registration), pointing at another agent's Space.
    registerMemorySystem({ slug: "grab", workspace_path: ws(), system_root: theirs });

    const out = payload<{ status: string; error?: string }>(
      await createMemorySystemDeleteTool().execute("1", { slug: "grab", trash: true, delete_fold_project: false }),
    );

    expect(out).toMatchObject({ status: "error", error: "trash_refused" });
    expect(fs.readFileSync(path.join(theirs, "READ.md"), "utf8")).toBe("read\n");
    expect(fs.existsSync(path.join(ws(), ".trash"))).toBe(false);
    expect(getMemorySystem("grab")).not.toBeNull();
    expect(coordinator.remove).not.toHaveBeenCalled();
  });

  it("still registers a Space of its own workspace and trashes it into that workspace", async () => {
    const root = writeSystem("kb");

    expect(await registerWith("kb", ws(), root)).toMatchObject({ status: "ok" });
    const out = payload<{ status: string; trashed_to?: string }>(
      await createMemorySystemDeleteTool().execute("1", { slug: "kb", trash: true, delete_fold_project: false }),
    );

    expect(out.status).toBe("ok");
    expect(path.dirname(String(out.trashed_to))).toBe(path.join(ws(), ".trash", "memory-systems"));
    expect(fs.existsSync(root)).toBe(false);
  });
});
