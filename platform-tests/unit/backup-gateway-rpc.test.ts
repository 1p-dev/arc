// Characterisation pins for the backup.* runtime RPCs (chunk 21), and the
// full restore's background preview and apply and Go live (2026-09-30).
//
// `backup/gateway.ts` is 312 lines with no test of its own. It is the whole
// contract the Backups UI talks to: the method names, the refusal codes and
// their sentences, the default export flags, the actor attribution, and the
// 24-hour TTL clamp on the download token a part is served through. All of it
// is pinned here against the plugin implementation where it sits, so the same
// cases must hold after the module becomes runtime code.
//
// `serveFilePath` is doubled at its REAL module (`agents/tools/serve-file.ts`),
// not at the `easy/plugin-sdk/easy-hosting` seam that re-exports it: the seam
// re-export is a live binding, so the double bites on both sides of the move,
// whereas a double aimed at the seam would go inert the moment `gateway.ts`
// imports the runtime module directly.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";

interface ServeFileOptions {
  filename: string;
  contentType: string;
  ttlMinutes: number;
  maxTtlMinutes: number;
  ownsFile?: boolean;
}

const serveFilePath = vi.fn((_path: string, _options: ServeFileOptions) => ({
  token: "serve-token-1",
  url: "/__files__/serve-token-1",
}));

vi.mock("../../runtime/src/agents/tools/serve-file.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  serveFilePath,
}));

const { setOrchestrationDbPathForTests: setDbPathForTests, closeOrchestrationDb: closeDb } = await import("../../runtime/src/easy-db/orchestration-store.js");
const { registerBackupGatewayMethods } = await import("../../runtime/src/backup/gateway.js");
const { listAudit } = await import("../../runtime/src/backup/audit.js");
const registry = await import("../../runtime/src/backup/registry.js");
const { configureSkillRoots, configureSystemSkillRoots } = await import(
  "../../runtime/src/backup/pack.js"
);
const { configureScheduledTaskAdapter, getScheduledTaskAdapter } = await import(
  "../../runtime/src/backup/scheduled-task-adapter.js"
);
const { setEasyDbPathForTests, closeEasyDb } = await import(
  "../../runtime/src/easy-db/database.js"
);

type GatewayApiArg = Parameters<typeof registerBackupGatewayMethods>[0];
type Handler = Parameters<GatewayApiArg["registerGatewayMethod"]>[1];
type CronAdapter = NonNullable<NonNullable<Parameters<Handler>[0]["context"]>["cron"]>;

interface Answer {
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
}

/** The exact method names the Backups UI calls. */
const ADVERTISED_BACKUP_METHODS = [
  "backup.audit.list",
  "backup.export.candidates",
  "backup.export.delete",
  "backup.export.estimate",
  "backup.export.list",
  "backup.export.rerun",
  "backup.export.start",
  "backup.export.status",
  "backup.import.apply",
  "backup.import.cancel",
  "backup.import.create",
  "backup.import.golive",
  "backup.import.plan",
  "backup.import.preview",
  "backup.import.status",
];

let tmpDir: string;
let skillsDir: string;
let handlers: Map<string, Handler>;

const PLATFORM_VERSION = "test-commit-sha";

function register(): void {
  handlers = new Map();
  registerBackupGatewayMethods(
    {
      registerGatewayMethod: (name: string, handler: Handler) => {
        handlers.set(name, handler);
      },
    },
    { platformVersion: PLATFORM_VERSION },
  );
}

async function call(
  method: string,
  params?: Record<string, unknown>,
  extra?: { actor?: string; cron?: CronAdapter },
): Promise<Answer> {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  let answer: Answer | undefined;
  await handler({
    params,
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
    connection: extra?.actor ? { principal: { id: extra.actor } } : undefined,
    context: extra?.cron ? { cron: extra.cron } : undefined,
  });
  if (!answer) throw new Error(`${method} never responded`);
  return answer;
}

beforeEach(() => {
  serveFilePath.mockClear();
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-rpc-"));
  setDbPathForTests(nodePath.join(tmpDir, "nested", "test.db"));
  setEasyDbPathForTests(nodePath.join(tmpDir, "nested", "easy.db"));
  // A shared skill on disk, so a global export has real content to pack and the
  // download-token pin below has a part to assert on rather than an empty loop.
  skillsDir = nodePath.join(tmpDir, "custom-skills");
  nodeFs.mkdirSync(nodePath.join(skillsDir, "demo-skill"), { recursive: true });
  nodeFs.writeFileSync(
    nodePath.join(skillsDir, "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\n---\n\nA demo skill.\n",
  );
  configureSkillRoots([skillsDir]);
  configureSystemSkillRoots([nodePath.join(tmpDir, "system-skills")]);
  configureScheduledTaskAdapter(null);
  register();
});

afterEach(async () => {
  // Every export a case started has finished before its store closes and its directory
  // goes. Several cases start one and assert only on the answer, and an export builds
  // detached from the request: one still writing its zip part when the directory was
  // removed was the v0.3.271 battery's uncaught ENOENT.
  for (const rec of registry.listExports(1000, 0)) {
    if (rec.status === "building") {
      await waitForExport(rec.id);
    }
  }
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function seedReadyExport(id: string): void {
  registry.createExport({
    id,
    createdBy: "operator-1",
    selection: { agents: "all" },
    scope: { kind: "global" },
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
  });
  registry.addExportPart({
    exportId: id,
    partNumber: 1,
    filename: `${id}-part1.zip`,
    sha256: "abc123",
    bytes: 128,
    serveToken: "stored-token",
  });
  registry.markExportReady(id, 1, 128, Date.now() + 3600_000);
}

/** Poll until the export leaves `building`, so no case waits on a fixed sleep. */
async function waitForExport(id: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rec = registry.getExport(id);
    if (rec && rec.status !== "building") return rec;
    if (Date.now() > deadline) {
      throw new Error(`export ${id} never left "building" (status ${rec?.status ?? "missing"})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("backup gateway RPC surface", () => {
  it("registers exactly the advertised method names", () => {
    expect([...handlers.keys()].sort()).toEqual(ADVERTISED_BACKUP_METHODS);
  });

  it("re-registering is safe: the same names, no more", () => {
    // plugin boot calls register() on every pass; a duplicate name would be a
    // silently replaced handler, not an error.
    register();
    expect([...handlers.keys()].sort()).toEqual(ADVERTISED_BACKUP_METHODS);
  });
});

describe("backup.export.start", () => {
  it("refuses with scope_required when no scope is given", async () => {
    const answer = await call("backup.export.start", { selection: { agents: "all" } });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "scope_required",
      message: "export scope is required",
    });
  });

  it("refuses a project entity type under a global scope, naming the type", async () => {
    // Global scope carries the two instance-wide types only. Everything else
    // belongs to a project, and exporting it globally would produce an archive
    // whose entities have no project to be restored into.
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { agents: "all" },
    });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: "backup: agent requires a project scope",
    });
  });

  it("refuses a global entity type under a project scope, naming the type", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "project", projectId: "p1" },
      selection: { skills: "all" },
    });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: "backup: skill requires global scope",
    });
  });

  it("refuses a legacy Projects snapshot outright", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { projects: "all" },
    });
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: "backup: legacy Projects snapshots cannot be created by schema v2",
    });
  });

  it("refuses a flow provider selected on its own: it rides in as a flow dependency", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "project", projectId: "p1" },
      selection: { flowProviders: "all" },
    });
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: "backup: flow providers can only be added as flow dependencies",
    });
  });

  it("refuses an empty selection with invalid_scope and its own sentence", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: {},
    });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: "backup: selection is empty",
    });
  });

  it("starts a global export and answers with its id", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
    }, { actor: "operator-7" });
    expect(answer.error ?? null).toBeNull();
    const exportId = (answer.payload as { exportId: string }).exportId;
    expect(typeof exportId).toBe("string");
    expect(registry.getExport(exportId)).not.toBeNull();
  });

  it("records the caller as the export's actor, defaulting to 'unknown'", async () => {
    const named = await call(
      "backup.export.start",
      { scope: { kind: "global" }, selection: { skills: "all" } },
      { actor: "operator-7" },
    );
    const anon = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
    });

    expect(registry.getExport((named.payload as { exportId: string }).exportId)?.createdBy).toBe(
      "operator-7",
    );
    expect(registry.getExport((anon.payload as { exportId: string }).exportId)?.createdBy).toBe(
      "unknown",
    );
  });

  it("defaults the flags to dependencies on, workspace files and secrets off", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
    });
    const rec = registry.getExport((answer.payload as { exportId: string }).exportId);
    expect(rec?.flags).toEqual({
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
    });
  });

  it("stores the caller's flags when they are given, secrets included", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
      flags: { includeDependencies: false, includeWorkspaceFiles: true, includeSecrets: true },
    });
    const rec = registry.getExport((answer.payload as { exportId: string }).exportId);
    expect(rec?.flags).toEqual({
      includeDependencies: false,
      includeWorkspaceFiles: true,
      includeSecrets: true,
    });
  });
});

describe("backup.export.status", () => {
  it("answers not_found for an unknown id", async () => {
    const answer = await call("backup.export.status", { exportId: "nope" });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({ code: "not_found", message: "export not found" });
  });

  it("answers not_found when no id is given at all", async () => {
    const answer = await call("backup.export.status");
    expect(answer.error?.code).toBe("not_found");
  });

  it("returns the prepared set's status, the record, and each part's state and link", async () => {
    seedReadyExport("exp-1");
    const answer = await call("backup.export.status", { exportId: "exp-1" });
    expect(answer.ok).toBe(true);
    const payload = answer.payload as {
      export: { id: string; status: string };
      exportId: string;
      status: string;
      mode: string;
      phase: string;
      parts: Record<string, unknown>[];
    };
    expect(payload.export.id).toBe("exp-1");
    expect(payload.export.status).toBe("ready");
    expect(payload).toMatchObject({ exportId: "exp-1", status: "ready", mode: "wholeSet", phase: "done" });
    expect(payload.parts).toHaveLength(1);
    expect(Object.keys(payload.parts[0]).sort()).toEqual([
      "bytes",
      "downloadUrl",
      "filename",
      "partNumber",
      "serveToken",
      "sha256",
      "state",
    ]);
    // The seeded part has no file on disk: nothing to download.
    expect(payload.parts[0]).toMatchObject({ state: "deleted", downloadUrl: null, serveToken: "" });
  });
});

describe("backup.export.list", () => {
  it("lists newest first and honours limit and offset", async () => {
    const realNow = Date.now;
    try {
      let t = 5_000_000;
      Date.now = () => (t += 1000);
      seedReadyExport("exp-1");
      seedReadyExport("exp-2");
      seedReadyExport("exp-3");
    } finally {
      Date.now = realNow;
    }

    const all = await call("backup.export.list");
    expect((all.payload as { exports: { id: string }[] }).exports.map((e) => e.id)).toEqual([
      "exp-3",
      "exp-2",
      "exp-1",
    ]);

    const page = await call("backup.export.list", { limit: 1, offset: 1 });
    expect((page.payload as { exports: { id: string }[] }).exports.map((e) => e.id)).toEqual([
      "exp-2",
    ]);
  });
});

describe("backup.export.delete", () => {
  it("answers not_found for an unknown id and writes no audit entry", async () => {
    const answer = await call("backup.export.delete", { exportId: "nope" });
    expect(answer.error).toEqual({ code: "not_found", message: "export not found" });
    expect(listAudit(100, 0, { action: "export.delete" })).toHaveLength(0);
  });

  it("deletes the export and its parts, and audits the delete against the actor", async () => {
    seedReadyExport("exp-1");
    const answer = await call("backup.export.delete", { exportId: "exp-1" }, { actor: "operator-9" });

    expect(answer.ok).toBe(true);
    expect(answer.payload).toEqual({ ok: true });
    expect(registry.getExport("exp-1")).toBeNull();
    expect(registry.listExportParts("exp-1")).toHaveLength(0);

    const audit = listAudit(100, 0, { action: "export.delete" });
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe("operator-9");
    expect(audit[0].targetId).toBe("exp-1");
  });
});

describe("backup.export.rerun", () => {
  it("answers not_found for an unknown id", async () => {
    const answer = await call("backup.export.rerun", { exportId: "nope" });
    expect(answer.error).toEqual({ code: "not_found", message: "export not found" });
  });

  it("creates a NEW export carrying the original's selection, scope and flags", async () => {
    registry.createExport({
      id: "exp-1",
      createdBy: "operator-1",
      selection: { agents: "all" },
      scope: { kind: "global" },
      flags: { includeDependencies: false, includeWorkspaceFiles: true, includeSecrets: true },
    });
    registry.markExportReady("exp-1", 1, 10, Date.now() + 3600_000);

    const answer = await call("backup.export.rerun", { exportId: "exp-1" }, { actor: "operator-2" });
    expect(answer.ok).toBe(true);
    const newId = (answer.payload as { exportId: string }).exportId;
    expect(newId).not.toBe("exp-1");

    const rerun = registry.getExport(newId);
    expect(rerun?.selection).toEqual({ agents: "all" });
    expect(rerun?.scope).toEqual({ kind: "global" });
    expect(rerun?.flags).toEqual({
      includeDependencies: false,
      includeWorkspaceFiles: true,
      includeSecrets: true,
    });
    // The re-run is attributed to whoever asked for it, not the original actor.
    expect(rerun?.createdBy).toBe("operator-2");
    // The original survives.
    expect(registry.getExport("exp-1")).not.toBeNull();
  });
});

describe("backup.export.candidates", () => {
  it("refuses with scope_required when no scope is given", async () => {
    const answer = await call("backup.export.candidates", { type: "agent" });
    expect(answer.error).toEqual({
      code: "scope_required",
      message: "export scope is required",
    });
  });

  it("refuses an unknown entity type with candidates_failed, naming the type", async () => {
    const answer = await call("backup.export.candidates", {
      type: "not-a-thing",
      scope: { kind: "global" },
    });
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("candidates_failed");
    expect(answer.error?.message).toContain("not-a-thing");
  });

  it("lists the shared skills on disk as candidates under a global scope", async () => {
    const answer = await call("backup.export.candidates", {
      type: "skill",
      scope: { kind: "global" },
    });
    expect(answer.error ?? null).toBeNull();
    const items = (answer.payload as { items: { id: string }[] }).items;
    expect(items.map((item) => item.id)).toContain("demo-skill");
  });

  it("refuses chats under a global scope: a conversation belongs to a project", async () => {
    const answer = await call("backup.export.candidates", {
      type: "chat",
      scope: { kind: "global" },
    });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "candidates_failed",
      message: "backup: chat requires a project scope",
    });
  });

  it("refuses a project entity type under a global scope with candidates_failed", async () => {
    const answer = await call("backup.export.candidates", {
      type: "job",
      scope: { kind: "global" },
    });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "candidates_failed",
      message: "backup: job requires a project scope",
    });
  });
});

describe("backup.import.create / status / cancel", () => {
  it("creates an import record and names the upload target", async () => {
    const answer = await call("backup.import.create", undefined, { actor: "operator-3" });
    expect(answer.ok).toBe(true);
    const payload = answer.payload as {
      importId: string;
      uploadTarget: { type: string; importId: string };
    };
    expect(typeof payload.importId).toBe("string");
    expect(payload.uploadTarget).toEqual({
      type: "backup-import",
      importId: payload.importId,
    });
    expect(typeof (payload as { freeBytes?: unknown }).freeBytes).toBe("number");
    const rec = registry.getImport(payload.importId);
    expect(rec?.createdBy).toBe("operator-3");
    expect(rec?.status).toBe("uploading");
  });

  it("refuses before anything moves when the parts will not fit, and creates nothing", async () => {
    const answer = await call("backup.import.create", { expectedBytes: 10 ** 15 });
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("insufficient_storage");
    expect(answer.error?.message).toContain(String(10 ** 15));
    // No import record: creating one audits `import.upload`.
    expect(listAudit(100, 0, { action: "import.upload" })).toHaveLength(0);
  });

  it("answers not_found on status for an unknown import", async () => {
    const answer = await call("backup.import.status", { importId: "nope" });
    expect(answer.error).toEqual({ code: "not_found", message: "import not found" });
  });

  it("returns the import's status, phase and restore state on status", async () => {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    const answer = await call("backup.import.status", { importId: id });
    expect(answer.payload).toEqual({
      importId: id,
      status: "uploading",
      phase: "receiving",
      source: "upload",
      progress: { entitiesDone: 0, entitiesTotal: 0 },
      parts: [],
      preview: null,
      hold: null,
      checklist: [],
      error: null,
    });
  });

  it("answers not_found on cancel for an unknown import, with no audit entry", async () => {
    const answer = await call("backup.import.cancel", { importId: "nope" });
    expect(answer.error).toEqual({ code: "not_found", message: "import not found" });
    expect(listAudit(100, 0, { action: "import.cancel" })).toHaveLength(0);
  });

  it("cancels an import, sets the status and audits it against the actor", async () => {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;

    const stagingDir = nodePath.join(tmpDir, "nested", "backups", "imports", id);
    nodeFs.mkdirSync(stagingDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(stagingDir, "export-abc-part-001.zip"), "part");

    const answer = await call("backup.import.cancel", { importId: id }, { actor: "operator-4" });
    expect(answer.ok).toBe(true);
    expect(answer.payload).toEqual({ ok: true });
    expect(registry.getImport(id)?.status).toBe("cancelled");
    // A cancelled restore's parts are deleted, not left on the volume.
    expect(nodeFs.existsSync(stagingDir)).toBe(false);

    const audit = listAudit(100, 0, { action: "import.cancel" });
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe("operator-4");
    expect(audit[0].targetId).toBe(id);
  });
});

describe("backup.import.preview / plan / apply refusals", () => {
  it("answers preview_failed for an import with nothing staged", async () => {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    const answer = await call("backup.import.preview", { importId: id });
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("preview_failed");
    expect(answer.error?.message.length).toBeGreaterThan(0);
  });

  it("answers plan_failed for an import with no preview diff", async () => {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    const answer = await call("backup.import.plan", { importId: id });
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("plan_failed");
  });

  it("answers apply_failed for an import with no preview diff", async () => {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    const answer = await call("backup.import.apply", { importId: id });
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("apply_failed");
  });

  it("refuses an unknown import id on all four, never throwing past respond", async () => {
    for (const method of ["backup.import.preview", "backup.import.plan", "backup.import.apply", "backup.import.golive"]) {
      const answer = await call(method, { importId: "nope" });
      expect(answer.ok, method).toBe(false);
      expect(answer.error?.code, method).toMatch(/^(preview|plan|apply|golive)_failed$/);
    }
  });
});

describe("backup.audit.list", () => {
  it("returns entries newest first with the default limit of 100", async () => {
    const realNow = Date.now;
    try {
      let t = 7_000_000;
      Date.now = () => (t += 1000);
      for (let i = 0; i < 105; i++) {
        registry.createExport({
          id: `exp-${i}`,
          createdBy: "operator-1",
          selection: {},
          scope: { kind: "global" },
          flags: {
            includeDependencies: true,
            includeWorkspaceFiles: false,
            includeSecrets: false,
          },
        });
        await call("backup.export.delete", { exportId: `exp-${i}` }, { actor: "operator-1" });
      }
    } finally {
      Date.now = realNow;
    }

    const answer = await call("backup.audit.list");
    const entries = (answer.payload as { entries: { targetId: string }[] }).entries;
    expect(entries).toHaveLength(100);
    expect(entries[0].targetId).toBe("exp-104");
  });

  it("passes the action and targetId filters through to the ledger", async () => {
    seedReadyExport("exp-1");
    seedReadyExport("exp-2");
    await call("backup.export.delete", { exportId: "exp-1" }, { actor: "operator-1" });
    await call("backup.export.delete", { exportId: "exp-2" }, { actor: "operator-1" });

    const filtered = await call("backup.audit.list", {
      action: "export.delete",
      targetId: "exp-1",
    });
    const entries = (filtered.payload as { entries: { targetId: string }[] }).entries;
    expect(entries.map((e) => e.targetId)).toEqual(["exp-1"]);

    // Control: without the filter both deletes come back.
    const unfiltered = await call("backup.audit.list");
    expect(
      (unfiltered.payload as { entries: { targetId: string }[] }).entries,
    ).toHaveLength(2);
  });
});

describe("the scheduled-task adapter the RPC layer installs from its call context", () => {
  // The adapter is host-supplied per call: the backup layer cannot list or
  // restore scheduled tasks without it, and a call that arrives before any
  // handler has installed one must say so by name rather than answer an empty
  // list (an empty list reads to an operator as "this instance has no tasks").
  it("refuses by name while no handler has installed one", () => {
    expect(() => getScheduledTaskAdapter()).toThrow(
      "scheduled-task backup adapter is unavailable",
    );
  });

  const fakeCron: CronAdapter = {
    list: async () => [{ id: "task-1", name: "nightly" }],
    getJob: (id: string) => (id === "task-1" ? { id: "task-1", name: "nightly" } : undefined),
    restorePortable: async (job) => job,
    remove: async () => ({ removed: true }),
  };

  it("is installed by a handler that carries a cron context, before its own work runs", async () => {
    // preview refuses (there is no such import), but configureBackupRuntime has
    // already run: the install is unconditional on the handler's outcome.
    const answer = await call("backup.import.preview", { importId: "nope" }, { cron: fakeCron });
    expect(answer.ok).toBe(false);
    expect(getScheduledTaskAdapter()).toBe(fakeCron);
  });

  it("is left alone by a handler called with no cron context", async () => {
    await call("backup.import.preview", { importId: "nope" });
    expect(() => getScheduledTaskAdapter()).toThrow(
      "scheduled-task backup adapter is unavailable",
    );

    // Control: the same call WITH a context does install one, so the assertion
    // above is about the missing context and not about the call doing nothing.
    await call("backup.import.preview", { importId: "nope" }, { cron: fakeCron });
    expect(getScheduledTaskAdapter()).toBe(fakeCron);
  });
});

describe("the download token an export part is served through", () => {
  it("is minted with a 24-hour TTL that is also its maximum", async () => {
    // The clamp is the security boundary: a backup archive holds every entity
    // on the instance, so its public download URL must not outlive its export.
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
    });
    const exportId = (answer.payload as { exportId: string }).exportId;
    // Wait on the export reaching a terminal status, not on a sleep: the part
    // pipeline is async and a fixed delay makes this case a coin toss that
    // reads as a passing assertion over zero calls.
    const rec = await waitForExport(exportId);
    expect(rec.status, rec.error ?? "no error").toBe("ready");

    // Control: an export with content really does mint a token. Without this
    // the loop below would pass vacuously on zero calls.
    expect(serveFilePath.mock.calls.length).toBeGreaterThan(0);

    for (const callArgs of serveFilePath.mock.calls) {
      const options = callArgs[1] as ServeFileOptions & { filename: string };
      // The parts, and the prepared-set manifest offered as the set's last link.
      expect(options.contentType).toBe(
        options.filename.endsWith(".master-manifest.json") ? "application/json" : "application/zip",
      );
      expect(options.ttlMinutes).toBe(24 * 60);
      expect(options.maxTtlMinutes).toBe(24 * 60);
      // Runtime-created: the part goes when its serve ends (#856).
      expect(options.ownsFile).toBe(true);
    }
  });
});
