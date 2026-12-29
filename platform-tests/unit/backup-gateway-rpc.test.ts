// Characterisation pins for the backup.* runtime RPCs (chunk 21), then the
// full backup round: the paged lists (candidates, counts, the export list, the
// preview's items and the audit log are cursor-paged, and export start and
// import plan take server-side "select all"), and the full restore's
// background preview and apply and Go live (2026-09-30).
//
// `backup/gateway.ts` is 312 lines with no test of its own. It is the whole
// contract the Backups UI talks to: the method names, the refusal codes and
// their sentences, the default export flags, the actor attribution, and the
// 24-hour TTL clamp on the download token a part is served through. All of it
// is pinned here against the plugin implementation where it sits, so the same
// cases must hold after the module becomes runtime code.
//
// `serveFilePath` is doubled at its REAL module (`agents/tools/serve-file.ts`),
// not at the `player-one/plugin-sdk/player-one-hosting` seam that re-exports it: the seam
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

// The planner and the apply are wrapped, not replaced, so a case can read the
// resolution the handler handed on while every other case runs them for real.
// The password re-check reads the user signed in on a browser device; this
// file stands one in for the right password and keeps the real refusals.
vi.mock("../../runtime/src/backup/reauth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/backup/reauth.js")>();
  return {
    ...actual,
    // Device "signed-in-device" belongs to operator-5.
    signedInUserId: (client: Parameters<typeof actual.signedInUserId>[0]) =>
      client?.connect?.device?.id === "signed-in-device" ? "operator-5" : null,
    verifyReauthProof: async (params: Parameters<typeof actual.verifyReauthProof>[0]) =>
      (params.proof as { password?: string } | undefined)?.password === "right" // secret-scan-ok: a test password
        ? { ok: true as const, userId: "operator-9" }
        : await actual.verifyReauthProof(params),
  };
});

// The v7 resolution's expansion is observed where the planner receives it.
vi.mock("../../runtime/src/backup/import-plan.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../runtime/src/backup/import-plan.js")>();
  return { ...original, planImport: vi.fn(original.planImport) };
});

vi.mock("../../runtime/src/backup/gateway.runtime.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../runtime/src/backup/gateway.runtime.js")>();
  return { ...original, planImport: vi.fn(original.planImport), applyImport: vi.fn(original.applyImport) };
});

const { setOrchestrationDbPathForTests: setDbPathForTests, closeOrchestrationDb: closeDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
const { registerBackupGatewayMethods } = await import("../../runtime/src/backup/gateway.js");
const { listAudit, writeAudit } = await import("../../runtime/src/backup/audit.js");
const registry = await import("../../runtime/src/backup/registry.js");
const { patchRestoreState } = await import("../../runtime/src/backup/restore-state.js");
const { configureSkillRoots, configureSystemSkillRoots } = await import(
  "../../runtime/src/backup/pack.js"
);
const { configureScheduledTaskAdapter, getScheduledTaskAdapter, installBackupAdapters } = await import(
  "../../runtime/src/backup/scheduled-task-adapter.js"
);
const { checkFresh } = await import("../../runtime/src/backup/fresh-check.js");
const { setProcessPlayerOneAuthServiceForTest } = await import(
  "../../runtime/src/gateway/player-one-auth-process.js"
);
const { setPlayerOneDbPathForTests, closePlayerOneDb } = await import(
  "../../runtime/src/player-one-db/database.js"
);
const backupRuntime = await import("../../runtime/src/backup/gateway.runtime.js");
const importPlan = await import("../../runtime/src/backup/import-plan.js");
const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
const { DEFAULT_PROJECT_ID, linkEntity } = await import("player-one/plugin-sdk/projects");
const { SELECTION_KEY_BY_TYPE } = await import("../../runtime/src/backup/manifest.js");
const { TokenShapeError } = await import("../../runtime/src/backup/token-scan.js");

type GatewayApiArg = Parameters<typeof registerBackupGatewayMethods>[0];
type Handler = Parameters<GatewayApiArg["registerGatewayMethod"]>[1];
type CronAdapter = import("../../runtime/src/backup/scheduled-task-adapter.js").ScheduledTaskAdapter;
type PlayerOneAuthService = import("../../runtime/src/gateway/player-one-auth-service.js").PlayerOneAuthService;
type ClientInternal = NonNullable<Parameters<Handler>[0]["client"]>["internal"];

const ADMIN_RESTORE_METHODS = new Set([
  "backup.audit.list",
  "backup.import.apply",
  "backup.import.cancel",
  "backup.import.create",
  "backup.import.golive",
  "backup.import.items",
  "backup.import.plan",
  "backup.import.preview",
  "backup.import.status",
  "backup.import.unlock",
  "backup.pull.confirm",
  "backup.pull.start",
  "backup.pull.status",
]);

interface Answer {
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
}

/** The exact method names the Backups UI calls, the move's included. */
const ADVERTISED_BACKUP_METHODS = [
  "backup.audit.list",
  "backup.export.candidates",
  "backup.export.counts",
  "backup.export.delete",
  "backup.export.estimate",
  "backup.export.estimate.release",
  "backup.export.hostStart",
  "backup.export.list",
  "backup.export.notes",
  "backup.export.rerun",
  "backup.export.revealCode",
  "backup.export.start",
  "backup.export.status",
  "backup.import.apply",
  "backup.import.cancel",
  "backup.import.create",
  "backup.import.golive",
  "backup.import.items",
  "backup.import.plan",
  "backup.import.preview",
  "backup.import.status",
  "backup.import.unlock",
  "backup.move.availability",
  "backup.move.issue",
  "backup.move.issueToVault",
  "backup.move.revoke",
  "backup.move.status",
  "backup.pull.confirm",
  "backup.pull.start",
  "backup.pull.status",
];

let tmpDir: string;
let skillsDir: string;
let handlers: Map<string, Handler>;
// Counting every type reads the agent config and the state directory: point both into the case's own directory.
const savedEnv = { PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR, PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH };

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
  extra?: { actor?: string; deviceId?: string | null; scopes?: string[]; internal?: ClientInternal },
): Promise<Answer> {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  const isRestoreOrAudit = ADMIN_RESTORE_METHODS.has(method);
  const deviceId =
    extra && "deviceId" in extra ? (extra.deviceId ?? undefined) : isRestoreOrAudit ? "signed-in-device" : undefined;
  const scopes = extra?.scopes !== undefined ? extra.scopes : isRestoreOrAudit ? ["operator.admin"] : undefined;
  let answer: Answer | undefined;
  await handler({
    params,
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
    connection: extra?.actor ? { principal: { id: extra.actor } } : undefined,
    client:
      deviceId || scopes || extra?.internal
        ? {
            connect: {
              ...(deviceId ? { device: { id: deviceId } } : {}),
              ...(scopes ? { scopes } : {}),
            },
            ...(extra?.internal ? { internal: extra.internal } : {}),
          }
        : undefined,
  });
  if (!answer) throw new Error(`${method} never responded`);
  return answer;
}

beforeEach(() => {
  serveFilePath.mockClear();
  setProcessPlayerOneAuthServiceForTest({
    getUserByDeviceId: (deviceId: string) => {
      if (deviceId === "signed-in-device") {
        return {
          id: "operator-5",
          username: "admin",
          role: "admin",
          createdAt: "2026-01-01T00:00:00.000Z",
          isSeedUser: true,
        };
      }
      if (deviceId === "member-device") {
        return {
          id: "member-1",
          username: "member",
          role: "user",
          createdAt: "2026-01-01T00:00:00.000Z",
          isSeedUser: false,
        };
      }
      return null;
    },
  } as unknown as PlayerOneAuthService);
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-rpc-"));
  setDbPathForTests(nodePath.join(tmpDir, "nested", "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "nested", "1p.db"));
  process.env.PLAYER_ONE_STATE_DIR = nodePath.join(tmpDir, "state");
  nodeFs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  process.env.PLAYER_ONE_CONFIG_PATH = nodePath.join(tmpDir, "1p.json");
  nodeFs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify({ agents: { list: [] } }));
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
  setProcessPlayerOneAuthServiceForTest(undefined);
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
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

/** Runs `fn` with a clock that ticks a second per read, so rows get distinct, ordered times. */
function withTickingClock(start: number, fn: () => void): void {
  const realNow = Date.now;
  try {
    let t = start;
    Date.now = () => (t += 1000);
    fn();
  } finally {
    Date.now = realNow;
  }
}

function seedExportRecord(
  id: string,
  selection: Record<string, unknown>,
  scope: Record<string, unknown> = { kind: "global" },
): void {
  registry.createExport({
    id,
    createdBy: "operator-1",
    selection: selection as never,
    scope: scope as never,
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
  });
  // Settled, so the teardown never waits on an export nothing is building.
  registry.markExportReady(id, 1, 1, Date.now() + 3600_000);
}

function seedSkill(name: string): void {
  nodeFs.mkdirSync(nodePath.join(skillsDir, name), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(skillsDir, name, "SKILL.md"), `---\nname: ${name}\n---\n\nBody.\n`);
}

function seedJob(id: string, title: string): void {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, createdAt, updatedAt, workspaces)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, title, "desc", now, now, "[]");
}

interface PageAnswer<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
}

/** Every page of a paged method, following its cursor to the end. */
async function walkPages<T>(
  method: string,
  params: Record<string, unknown>,
  extra?: Parameters<typeof call>[2],
): Promise<PageAnswer<T>[]> {
  const pages: PageAnswer<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const answer = await call(method, { ...params, ...(cursor ? { cursor } : {}) }, extra);
    expect(answer.error ?? null, method).toBeNull();
    const page = answer.payload as PageAnswer<T>;
    pages.push(page);
    if (!page.nextCursor) {
      return pages;
    }
    cursor = page.nextCursor;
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
    const flags = { includeDependencies: false, includeWorkspaceFiles: true, includeSecrets: true };
    // Secrets need the password again and a passphrase.
    const noPassword = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
      flags,
    });
    expect(noPassword.error?.code).toBe("reauth_required");
    const noPassphrase = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
      flags,
      reauth: { password: "right" }, // secret-scan-ok: a test password
    });
    expect(noPassphrase.error?.code).toBe("passphrase_required");
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
      flags,
      reauth: { password: "right" }, // secret-scan-ok: a test password
      passphrase: "a long enough passphrase", // secret-scan-ok: a test passphrase
    });
    expect(answer.error ?? null).toBeNull();
    const rec = registry.getExport((answer.payload as { exportId: string }).exportId);
    // The password's owner is the actor.
    expect(rec?.createdBy).toBe("operator-9");
    expect(rec?.flags).toEqual({
      includeDependencies: false,
      includeWorkspaceFiles: true,
      includeSecrets: true,
    });
  });

  it('keeps "all" with its exclusions, so the stored selection never lists every id', async () => {
    seedSkill("second-skill");
    seedSkill("third-skill");
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all", systemNotes: "all" },
      exclude: { skills: ["second-skill"] },
    });
    expect(answer.error ?? null).toBeNull();
    const rec = registry.getExport((answer.payload as { exportId: string }).exportId);
    // The export leaves the ids out when it packs (resolveSelection); the record keeps "all".
    expect(rec?.selection).toEqual({ skills: "all", systemNotes: "all" });
    expect(rec?.exclude).toEqual({ skills: ["second-skill"] });
  });

  it("leaves the selection as sent when exclude is empty", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
      exclude: { skills: [] },
    });
    const rec = registry.getExport((answer.payload as { exportId: string }).exportId);
    expect(rec?.selection).toEqual({ skills: "all" });
  });

  it("refuses an exclusion on a key that is not selected as all", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: ["demo-skill"] },
      exclude: { skills: ["demo-skill"] },
    });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: 'backup: exclude on \'skills\' needs that selection to be "all"',
    });
    expect(registry.listExportsBefore(null, 10)).toHaveLength(0);
  });

  it("refuses an exclude that is not an object of id lists", async () => {
    const answer = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
      exclude: { skills: "demo-skill" },
    });
    expect(answer.error).toEqual({
      code: "invalid_scope",
      message: "backup: exclude on 'skills' must be a list of ids",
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

describe("backup.export.notes", () => {
  type Note = { kind: string; type?: string; id?: string; reason?: string; archivePath?: string };

  /** A finished export that left out 150 chats and flagged five files, two of them listed. */
  function seedNotedExport(id: string): void {
    seedReadyExport(id);
    writeAudit("operator-1", "export.ready", id, {
      partCount: 1,
      skippedCount: 150,
      skipped: Array.from({ length: 150 }, (_, n) => ({ type: "chat", id: `chat-${n}`, reason: `chat ${n} has no messages` })),
      warnings: [
        { kind: "tokenShape", archivePath: "workspaces/ws-1/files/a.txt" },
        { kind: "tokenShape", archivePath: "chats/c-1/uploads/b.txt" },
      ],
      warningCount: 5,
    });
  }

  it("lists the first hundred skipped items in the status, and counts them all", async () => {
    seedNotedExport("exp-notes");
    const status = (await call("backup.export.status", { exportId: "exp-notes" }, { scopes: ["operator.admin"] })).payload as {
      skipped: unknown[];
      skippedCount: number;
      warnings: unknown[];
      warningCount: number;
    };
    expect(status.skipped).toHaveLength(100);
    expect(status.skippedCount).toBe(150);
    expect(status.warnings).toHaveLength(2);
    expect(status.warningCount).toBe(5);
  });

  it("pages every skipped item with its reason, then the listed warnings, then how many more were counted", async () => {
    seedNotedExport("exp-notes");
    // As an administrator reads them: a reader is told the flagged files' store and count (reader-view.ts).
    const pages = await walkPages<Note>("backup.export.notes", { exportId: "exp-notes", limit: 60 }, { scopes: ["operator.admin"] });
    expect(pages.map((page) => page.items.length)).toEqual([60, 60, 33]);
    expect(pages.every((page) => page.total === 153)).toBe(true);
    const notes = pages.flatMap((page) => page.items);
    expect(notes.slice(0, 150)).toEqual(
      Array.from({ length: 150 }, (_, n) => ({ kind: "skipped", type: "chat", id: `chat-${n}`, reason: `chat ${n} has no messages` })),
    );
    expect(notes.slice(150)).toEqual([
      // Recorded before warnings were grouped by store: they carry no group.
      { kind: "tokenShape", archivePath: "workspaces/ws-1/files/a.txt", group: "" },
      { kind: "tokenShape", archivePath: "chats/c-1/uploads/b.txt", group: "" },
      // Five warnings were counted and two listed.
      { kind: "skipped", type: "more", id: "and 3 more", reason: "Counted but not listed." },
    ]);
  });

  it("answers an export still being prepared with nothing yet", async () => {
    seedReadyExport("exp-quiet");
    expect((await call("backup.export.notes", { exportId: "exp-quiet" })).payload).toEqual({
      items: [],
      nextCursor: null,
      total: 0,
    });
  });

  it("refuses an unknown export, a cursor of another export's list and a forged cursor", async () => {
    seedNotedExport("exp-a");
    seedNotedExport("exp-b");
    expect((await call("backup.export.notes", { exportId: "nope" })).error).toEqual({
      code: "not_found",
      message: "export not found",
    });
    const first = (await call("backup.export.notes", { exportId: "exp-a", limit: 10 })).payload as PageAnswer<Note>;
    expect(first.nextCursor).toEqual(expect.any(String));
    expect((await call("backup.export.notes", { exportId: "exp-b", cursor: first.nextCursor })).error?.code).toBe(
      "invalid_cursor",
    );
    const forged = Buffer.from(JSON.stringify({ v: 1, k: "exp-a", i: -5 })).toString("base64url");
    expect((await call("backup.export.notes", { exportId: "exp-a", cursor: forged })).error?.code).toBe(
      "invalid_cursor",
    );
    expect((await call("backup.export.notes", { exportId: "exp-a", cursor: "!" })).error?.code).toBe(
      "invalid_cursor",
    );
  });
});

describe("what a caller without operator.admin reads of an export", () => {
  const ADMIN = ["operator.read", "operator.write", "operator.admin"];
  const READER = ["operator.read"];
  const LEFT_OUT = "Its name is a credential store's: it travels only in a backup with secrets.";

  function seedFailedExport(id: string, error: string): void {
    registry.createExport({
      id,
      createdBy: "operator-1",
      selection: { agents: "all" },
      scope: { kind: "global" },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    });
    registry.markExportFailed(id, error);
    writeAudit("operator-1", "export.failed", id, { error });
  }

  it("never names a file failed on, flagged or left out for a credential on any surface; an administrator reads them all", async () => {
    // Failed by the token scan on a system store's file, and an older failure worded before the store was named.
    seedFailedExport("exp-failed", new TokenShapeError("instance/files/state/agents/main/agent/models.json").message);
    seedFailedExport(
      "exp-failed-old",
      "backup: instance/files/state/telegram/notes.txt holds text shaped like a credential, and this backup does not include secrets.",
    );
    // An export whose notes are rows: a file left out for its name, a flagged file, a masked store, an empty chat.
    seedReadyExport("exp-rows");
    registry.setExportNotes("exp-rows", [
      { kind: "skipped", type: "chat", id: "chat-1", reason: "chat chat-1 has no messages", group: "chat", secretName: false },
      { kind: "skipped", type: "file", id: "workspaces/ws-1/files/agents/voice/auth-profiles.json", reason: LEFT_OUT, group: "workspaces/ws-1", secretName: true },
      { kind: "tokenShape", archivePath: "workspaces/ws-1/files/flagged.md", group: "workspaces/ws-1" },
      { kind: "masked", archivePath: "instance/rows/1p.db/engram_runs.jsonl", group: "table:1p.db:engram_runs" },
    ]);
    writeAudit("operator-1", "export.ready", "exp-rows", {
      skippedCount: 2,
      skipped: [{ type: "chat", id: "chat-1", reason: "chat chat-1 has no messages" }],
      leftOutForNameCount: 1,
      warnings: [
        { kind: "tokenShape", archivePath: "workspaces/ws-1/files/flagged.md", group: "workspaces/ws-1" },
        { kind: "masked", archivePath: "instance/rows/1p.db/engram_runs.jsonl", group: "table:1p.db:engram_runs" },
      ],
      warningCount: 2,
    });
    // An export made before notes were rows, whose audit entry kept every file left out for its name.
    seedReadyExport("exp-legacy");
    writeAudit("operator-1", "export.ready", "exp-legacy", {
      skippedCount: 2,
      skipped: [
        { type: "file", id: "workspaces/ws-2/files/.npmrc", reason: LEFT_OUT },
        { type: "chat", id: "chat-2", reason: "chat chat-2 has no messages" },
      ],
      warnings: [{ kind: "tokenShape", archivePath: "workspaces/ws-2/files/legacy-notes.md" }],
      warningCount: 1,
    });
    const named = ["agent/models.json", "telegram/notes.txt", "auth-profiles.json", "flagged.md", ".npmrc", "legacy-notes.md"];

    const read = async (scopes: string[], includeAudit: boolean) => {
      const answers = [
        ...(await Promise.all(
          ["exp-failed", "exp-failed-old", "exp-rows", "exp-legacy"].map((exportId) =>
            call("backup.export.status", { exportId }, { scopes }),
          ),
        )),
        await call("backup.export.list", { limit: 100 }, { scopes }),
        ...(includeAudit ? [await call("backup.audit.list", { limit: 100 }, { scopes })] : []),
        await call("backup.export.notes", { exportId: "exp-rows", limit: 100 }, { scopes }),
        await call("backup.export.notes", { exportId: "exp-legacy", limit: 100 }, { scopes }),
      ];
      expect(answers.every((answer) => answer.ok)).toBe(true);
      return answers;
    };

    // The check can see every path where an administrator reads it...
    const forAdmin = JSON.stringify(await read(ADMIN, true));
    for (const path of named) {
      expect(forAdmin, path).toContain(path);
    }
    // ...and a reader reads none of them, only each store and how many (and cannot list the audit log).
    const auditForReader = await call("backup.audit.list", { limit: 100 }, { scopes: READER });
    expect(auditForReader.ok).toBe(false);
    expect(auditForReader.error?.code).toBe("INVALID_REQUEST");
    const forReader = await read(READER, false);
    const text = JSON.stringify(forReader);
    for (const path of named) {
      expect(text, path).not.toContain(path);
    }
    const [failed, failedOld, rows] = forReader.map((answer) => answer.payload as Record<string, unknown>);
    expect(failed.error).toMatch(/^backup: a file in \S+ \(an administrator can see which\) holds text shaped like a credential/);
    expect(failedOld.error).toContain("a file in path:state:telegram (an administrator can see which)");
    expect(rows.warnings).toEqual([
      { kind: "masked", archivePath: "instance/rows/1p.db/engram_runs.jsonl", group: "table:1p.db:engram_runs" },
    ]);
    expect(rows.warningCount).toBe(2);
    const notes = forReader[5].payload as { items: Array<Record<string, unknown>>; total: number };
    expect(notes.items).toEqual([
      expect.objectContaining({ kind: "skipped", type: "secretFiles", id: "workspaces/ws-1" }),
      expect.objectContaining({ kind: "skipped", type: "flaggedFiles", id: "workspaces/ws-1" }),
      { kind: "skipped", type: "chat", id: "chat-1", reason: "chat chat-1 has no messages" },
      { kind: "masked", archivePath: "instance/rows/1p.db/engram_runs.jsonl", group: "table:1p.db:engram_runs" },
    ]);
    expect(notes.total).toBe(4);
    const legacy = forReader[6].payload as { items: Array<Record<string, unknown>> };
    expect(legacy.items).toEqual([
      expect.objectContaining({ type: "secretFiles", id: "workspaces/ws-2", reason: expect.stringMatching(/^1 file left out/) }),
      expect.objectContaining({ type: "flaggedFiles", id: "workspaces/ws-2" }),
      { kind: "skipped", type: "chat", id: "chat-2", reason: "chat chat-2 has no messages" },
    ]);
  });
});

describe("backup.export.list", () => {
  type Row = {
    exportId: string;
    kind: string;
    createdAt: string;
    status: string;
    includesSecrets: boolean;
    encrypted: boolean;
    partCount: number | null;
    totalBytes: number | null;
    section: string | null;
    selection: Record<string, unknown>;
    expiresAt: string | null;
    error: string | null;
  };

  it("pages newest first by cursor, with the total beside it", async () => {
    withTickingClock(5_000_000, () => {
      seedReadyExport("exp-1");
      seedReadyExport("exp-2");
      seedReadyExport("exp-3");
    });

    const first = await call("backup.export.list", { limit: 2 });
    const firstPage = first.payload as PageAnswer<Row>;
    expect(firstPage.items.map((row) => row.exportId)).toEqual(["exp-3", "exp-2"]);
    expect(firstPage.total).toBe(3);
    expect(firstPage.nextCursor).toEqual(expect.any(String));

    const second = await call("backup.export.list", { limit: 2, cursor: firstPage.nextCursor });
    const secondPage = second.payload as PageAnswer<Row>;
    expect(secondPage.items.map((row) => row.exportId)).toEqual(["exp-1"]);
    expect(secondPage.nextCursor).toBeNull();
    expect(secondPage.total).toBe(3);
  });

  it("maps a record to the list row the Backup tab reads", async () => {
    withTickingClock(6_000_000, () => {
      seedReadyExport("exp-ready");
      seedExportRecord("exp-failed", { chats: "all" }, { kind: "project", projectId: "p1" });
    });
    registry.markExportFailed("exp-failed", "packing chat c1 failed");

    const rows = (await call("backup.export.list")).payload as PageAnswer<Row>;
    const ready = rows.items.find((row) => row.exportId === "exp-ready");
    const failed = rows.items.find((row) => row.exportId === "exp-failed");
    const readyRecord = registry.getExport("exp-ready");
    expect(ready).toEqual({
      exportId: "exp-ready",
      kind: "selective",
      createdAt: new Date(readyRecord!.createdAt).toISOString(),
      status: "ready",
      includesSecrets: false,
      encrypted: false,
      partCount: 1,
      totalBytes: 128,
      section: "agents",
      selection: { agents: "all" },
      expiresAt: new Date(readyRecord!.ttlExpiresAt!).toISOString(),
      error: null,
      errorCode: null,
    });
    // A failure with no kind of its own is "failed", for the row's general reason.
    expect(failed).toMatchObject({
      status: "failed",
      section: "chats",
      expiresAt: null,
      error: "packing chat c1 failed",
      errorCode: "failed",
    });
  });

  it("filters the kind on the server: a full backup is one whose scope is the instance", async () => {
    withTickingClock(7_000_000, () => {
      seedExportRecord("exp-selective", { agents: "all" }, { kind: "allProjects" });
      seedExportRecord("exp-full", { agents: "all", instance: "all" }, { kind: "instance" });
    });
    const full = (await call("backup.export.list", { kind: "full" })).payload as PageAnswer<Row>;
    expect(full.items.map((row) => [row.exportId, row.kind, row.section])).toEqual([["exp-full", "full", null]]);
    expect(full.total).toBe(1);
    const selective = (await call("backup.export.list", { kind: "selective" })).payload as PageAnswer<Row>;
    expect(selective.items.map((row) => row.exportId)).toEqual(["exp-selective"]);
    const all = (await call("backup.export.list", { kind: "all" })).payload as PageAnswer<Row>;
    expect(all.total).toBe(2);
  });

  it("filters the section on the server, paging within the matches", async () => {
    withTickingClock(8_000_000, () => {
      seedExportRecord("agents-1", { agents: ["a1"] }, { kind: "allProjects" });
      seedExportRecord("skills-1", { skills: "all" });
      seedExportRecord("agents-2", { agents: "all" }, { kind: "allProjects" });
      seedExportRecord("bundle-1", { agents: "all", jobs: "all", flows: "all" }, { kind: "allProjects" });
      seedExportRecord("agents-3", { agents: "all" }, { kind: "allProjects" });
    });
    const pages = await walkPages<Row>("backup.export.list", { section: "agents", limit: 2 });
    expect(pages.flatMap((page) => page.items.map((row) => row.exportId))).toEqual(["agents-3", "agents-2", "agents-1"]);
    expect(pages.map((page) => page.total)).toEqual([3, 3]);
    const bundle = (await call("backup.export.list", { section: "projectBundle" })).payload as PageAnswer<Row>;
    expect(bundle.items.map((row) => row.exportId)).toEqual(["bundle-1"]);
  });

  it("scans past one batch: every matching row once, the total exact", async () => {
    withTickingClock(9_000_000, () => {
      for (let i = 0; i < 450; i++) {
        seedExportRecord(`exp-${String(i).padStart(3, "0")}`, i % 3 === 0 ? { chats: "all" } : { skills: "all" });
      }
    });
    const pages = await walkPages<Row>("backup.export.list", { section: "chats", limit: 40 });
    const ids = pages.flatMap((page) => page.items.map((row) => row.exportId));
    expect(ids).toHaveLength(150);
    expect(new Set(ids).size).toBe(150);
    expect(ids[0]).toBe("exp-447");
    expect(ids.at(-1)).toBe("exp-000");
    expect(pages[0].total).toBe(150);
  });

  it("does not repeat a row when an export is created between two pages", async () => {
    withTickingClock(10_000_000, () => {
      seedReadyExport("exp-1");
      seedReadyExport("exp-2");
      seedReadyExport("exp-3");
    });
    const first = (await call("backup.export.list", { limit: 2 })).payload as PageAnswer<Row>;
    withTickingClock(20_000_000, () => seedReadyExport("exp-new"));
    // An offset of two would now land on exp-2 again.
    const second = (await call("backup.export.list", { limit: 2, cursor: first.nextCursor })).payload as PageAnswer<Row>;
    expect(second.items.map((row) => row.exportId)).toEqual(["exp-1"]);
  });

  it("refuses a malformed cursor, an unknown kind and an unknown section by name", async () => {
    expect((await call("backup.export.list", { cursor: "not a cursor" })).error?.code).toBe("invalid_cursor");
    expect((await call("backup.export.list", { kind: "partial" })).error).toEqual({
      code: "invalid_params",
      message: "unknown export kind: partial",
    });
    expect((await call("backup.export.list", { section: "toString" })).error).toEqual({
      code: "invalid_params",
      message: "unknown export section: toString",
    });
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
      // A valid pair: a re-run goes through the same scope checks as a new backup.
      selection: { skills: "all" },
      scope: { kind: "global" },
      flags: { includeDependencies: false, includeWorkspaceFiles: true, includeSecrets: true },
    });
    registry.markExportReady("exp-1", 1, 10, Date.now() + 3600_000);

    // The passphrase is never kept, so re-running a secrets-ticked backup asks
    // for the password and a passphrase again, as a new one does.
    const noPassword = await call("backup.export.rerun", { exportId: "exp-1" }, { actor: "operator-2" });
    expect(noPassword.error?.code).toBe("reauth_required");
    const reauth = { password: "right" }; // secret-scan-ok: a test password
    const noPassphrase = await call("backup.export.rerun", { exportId: "exp-1", reauth }, { actor: "operator-2" });
    expect(noPassphrase.error?.code).toBe("passphrase_required");
    const answer = await call(
      "backup.export.rerun",
      { exportId: "exp-1", reauth, passphrase: "a long enough passphrase" }, // secret-scan-ok: a test passphrase
      { actor: "operator-2" },
    );
    expect(answer.ok).toBe(true);
    const newId = (answer.payload as { exportId: string }).exportId;
    expect(newId).not.toBe("exp-1");

    const rerun = registry.getExport(newId);
    expect(rerun?.selection).toEqual({ skills: "all" });
    expect(rerun?.scope).toEqual({ kind: "global" });
    expect(rerun?.flags).toEqual({
      includeDependencies: false,
      includeWorkspaceFiles: true,
      includeSecrets: true,
    });
    // The re-run is attributed to whoever proved the password, not the original actor.
    expect(rerun?.createdBy).toBe("operator-9");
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

  it("lists the shared skills on disk as a page of candidates under a global scope", async () => {
    const answer = await call("backup.export.candidates", {
      type: "skill",
      scope: { kind: "global" },
    });
    expect(answer.error ?? null).toBeNull();
    expect(answer.payload).toEqual({ items: [{ id: "demo-skill", name: "demo-skill" }], nextCursor: null, total: 1 });
  });

  it("pages by cursor in name order and searches on the server", async () => {
    seedSkill("beta-skill");
    seedSkill("Alpha-Skill");
    const pages = await walkPages<{ id: string }>("backup.export.candidates", {
      type: "skill",
      scope: { kind: "global" },
      limit: 1,
    });
    expect(pages.map((page) => page.items.map((item) => item.id))).toEqual([
      ["Alpha-Skill"],
      ["beta-skill"],
      ["demo-skill"],
    ]);
    expect(pages.map((page) => page.total)).toEqual([3, 3, 3]);

    const search = await call("backup.export.candidates", { type: "skill", scope: { kind: "global" }, query: "ALPHA" });
    expect(search.payload).toEqual({ items: [{ id: "Alpha-Skill", name: "Alpha-Skill" }], nextCursor: null, total: 1 });
  });

  it("keeps a project scope's candidates to its project graph", async () => {
    seedJob("job-in", "In the project");
    seedJob("job-out", "Not linked");
    linkEntity("job", "job-in", DEFAULT_PROJECT_ID);
    const answer = await call("backup.export.candidates", {
      type: "job",
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
    });
    expect(answer.payload).toEqual({ items: [{ id: "job-in", name: "In the project" }], nextCursor: null, total: 1 });
  });

  it("answers a malformed cursor with invalid_cursor", async () => {
    const answer = await call("backup.export.candidates", {
      type: "skill",
      scope: { kind: "global" },
      cursor: "%%%",
    });
    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("invalid_cursor");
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

describe("backup.export.counts", () => {
  const cron: CronAdapter = {
    list: async () => [
      { id: "task-1", name: "nightly" },
      { id: "task-2", name: "weekly" },
    ],
    getJob: () => undefined,
    restorePortable: async (job) => job,
    remove: async () => ({ removed: false }),
  };

  it("refuses with scope_required when no scope is given", async () => {
    expect((await call("backup.export.counts", {})).error).toEqual({
      code: "scope_required",
      message: "export scope is required",
    });
  });

  it("counts the two instance-wide types for a global scope, and only those", async () => {
    seedSkill("second-skill");
    const answer = await call("backup.export.counts", { scope: { kind: "global" } });
    expect(answer.payload).toEqual({ counts: { skill: 2, systemNote: 0 } });
  });

  it("counts every project type plus chats and project skills within a project's graph", async () => {
    seedJob("job-in", "In the project");
    seedJob("job-in-2", "Also in");
    seedJob("job-out", "Not linked");
    linkEntity("job", "job-in", DEFAULT_PROJECT_ID);
    linkEntity("job", "job-in-2", DEFAULT_PROJECT_ID);
    installBackupAdapters({ scheduledTasks: cron });
    const answer = await call("backup.export.counts", { scope: { kind: "project", projectId: DEFAULT_PROJECT_ID } });
    expect(answer.error ?? null).toBeNull();
    const counts = (answer.payload as { counts: Record<string, number> }).counts;
    expect(Object.keys(counts).toSorted()).toEqual(
      ["agent", "chat", "contactList", "flow", "job", "memorySystem", "projectSkill", "scheduledTask", "workspace"].toSorted(),
    );
    // Eligibility: the unlinked job is not the project's.
    expect(counts.job).toBe(2);
    // A scheduled task nobody filed is the Default Project's, here and in the list to pick from.
    expect(counts.scheduledTask).toBe(2);
    const tasks = await call("backup.export.candidates", {
      type: "scheduledTask",
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
    });
    expect((tasks.payload as PageAnswer<{ id: string }>).items.map((item) => item.id)).toEqual(["task-1", "task-2"]);
    // One call gives what the candidates list reports as its total.
    const candidates = await call("backup.export.candidates", {
      type: "job",
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
    });
    expect((candidates.payload as PageAnswer<unknown>).total).toBe(counts.job);
  });

  it("counts every type for the instance scope, with no eligibility filter", async () => {
    seedJob("job-in", "In the project");
    seedJob("job-out", "Not linked");
    linkEntity("job", "job-in", DEFAULT_PROJECT_ID);
    installBackupAdapters({ scheduledTasks: cron });
    const answer = await call("backup.export.counts", { scope: { kind: "instance" } });
    expect(answer.error ?? null).toBeNull();
    const counts = (answer.payload as { counts: Record<string, number> }).counts;
    expect(Object.keys(counts).toSorted()).toEqual(
      Object.keys(SELECTION_KEY_BY_TYPE)
        .filter((type) => type !== "projects")
        .toSorted(),
    );
    expect(counts.job).toBe(2);
    expect(counts.scheduledTask).toBe(2);
    expect(counts.skill).toBe(1);
  });

  it("fails by name when one type cannot be counted, rather than answering a quiet zero", async () => {
    // No scheduled-task adapter on this call: the scheduled-task count cannot be taken.
    const answer = await call("backup.export.counts", { scope: { kind: "project", projectId: DEFAULT_PROJECT_ID } });
    expect(answer.ok).toBe(false);
    expect(answer.error).toEqual({
      code: "counts_failed",
      message: "scheduledTask: scheduled-task backup adapter is unavailable",
    });
  });
});

describe("backup.import.items", () => {
  const diff = [
    { type: "agent", id: "a1", name: "Alpha", action: "collision" },
    {
      type: "workspace",
      id: "w1",
      name: "Work",
      action: "new",
      addedBy: "dependency",
      dependencyReason: "required by agent:a1",
    },
    { type: "job", id: "j1", name: "Nightly", action: "missing_dep", missing: ["agent:gone"], addedBy: "selection" },
    { type: "job", id: "j2", name: "Weekly", action: "collision" },
  ];

  async function previewedImport(): Promise<string> {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    registry.updateImportStatus(id, "previewed", { diffJson: JSON.stringify(diff) });
    return id;
  }

  it("answers not_found for an unknown import and not_previewed before a preview", async () => {
    expect((await call("backup.import.items", { importId: "nope" })).error).toEqual({
      code: "not_found",
      message: "import not found",
    });
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    expect((await call("backup.import.items", { importId: id })).error).toEqual({
      code: "not_previewed",
      message: "import has not been previewed",
    });
  });

  it("pages the stored preview in its own order, as full item rows", async () => {
    const importId = await previewedImport();
    const pages = await walkPages<Record<string, unknown>>("backup.import.items", { importId, limit: 3 });
    expect(pages).toHaveLength(2);
    expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(["a1", "w1", "j1", "j2"]);
    expect(pages[0].items[1]).toEqual({
      type: "workspace",
      id: "w1",
      name: "Work",
      action: "new",
      missing: [],
      addedBy: "dependency",
      dependencyReason: "required by agent:a1",
    });
    expect(pages[0].items[2]).toMatchObject({ missing: ["agent:gone"], addedBy: "selection", dependencyReason: null });
  });

  it("filters by action, type and query, and counts only the matches", async () => {
    const importId = await previewedImport();
    const collisions = await call("backup.import.items", { importId, filter: { action: "collision" } });
    expect(collisions.payload).toMatchObject({ total: 2, nextCursor: null });
    expect((collisions.payload as PageAnswer<{ id: string }>).items.map((item) => item.id)).toEqual(["a1", "j2"]);
    const jobs = await call("backup.import.items", { importId, filter: { type: "job", query: "WEEK" } });
    expect((jobs.payload as PageAnswer<{ id: string }>).items.map((item) => item.id)).toEqual(["j2"]);
  });

  it("answers a malformed cursor with invalid_cursor", async () => {
    const importId = await previewedImport();
    expect((await call("backup.import.items", { importId, cursor: "!" })).error?.code).toBe("invalid_cursor");
  });
});

describe("backup.import.plan / apply with a v7 resolution", () => {
  const diff = [
    { type: "agent", id: "a1", name: "Alpha", action: "collision" },
    { type: "workspace", id: "w1", name: "Work", action: "new" },
    { type: "job", id: "j2", name: "Weekly", action: "collision" },
  ];
  const v7 = {
    missingDeps: "skip",
    projectIdMap: { p1: "p9" },
    defaultCollision: "skip",
    collisionExceptions: { "job:j2": "overwrite" },
    selection: { mode: "all", except: ["workspace:w1"] },
  };
  const expanded = {
    missingDeps: "skip",
    projectIdMap: { p1: "p9" },
    perEntity: { "agent:a1": "skip", "workspace:w1": "skip", "job:j2": "overwrite" },
    selectedEntityKeys: ["agent:a1", "job:j2"],
    exceptEntityKeys: ["workspace:w1"],
  };

  async function previewedImport(): Promise<string> {
    const created = await call("backup.import.create");
    const id = (created.payload as { importId: string }).importId;
    registry.updateImportStatus(id, "previewed", { diffJson: JSON.stringify(diff) });
    // The preview's own summary, which plan and apply read: a merge with nothing blocking.
    patchRestoreState(id, {
      preview: {
        summary: {
          sourceRuntimeVersion: "0.3.276",
          sourceInstanceLabel: null,
          counts: { agent: 1, workspace: 1, job: 1 },
          restoredBytes: 0,
          hasInstanceEntity: false,
          includesSecrets: false,
          encrypted: false,
        },
        fullRestore: false,
        fresh: null,
        blockers: [],
        counts: { new: 1, collision: 2, missingDep: 0 },
        projectMappings: [],
        requiresTargetProject: false,
        projects: [],
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
      },
    });
    return id;
  }

  it("hands the planner the resolution expanded over the stored diff", async () => {
    const importId = await previewedImport();
    // Nothing is staged, so planning itself fails; what matters is what it was given.
    await call("backup.import.plan", { importId, resolution: v7 });
    expect(vi.mocked(importPlan.planImport)).toHaveBeenLastCalledWith(importId, expanded);
  });

  it("refuses an apply without the plan's digest, before anything runs", async () => {
    const importId = await previewedImport();
    const answer = await call("backup.import.apply", { importId, resolution: v7 });
    expect(answer.ok).toBe(false);
    expect(answer.error?.message).toContain("digest");
    expect(vi.mocked(backupRuntime.applyImport)).not.toHaveBeenCalled();
  });

  it("refuses an old-shape resolution: the page sends the v7 one", async () => {
    const importId = await previewedImport();
    vi.mocked(importPlan.planImport).mockClear();
    const old = { perEntity: { "agent:a1": "overwrite" }, missingDeps: "abort", selectedEntityKeys: ["agent:a1"] };
    const answer = await call("backup.import.plan", { importId, resolution: old });
    expect(answer.error?.code).toBe("plan_failed");
    expect(vi.mocked(importPlan.planImport)).not.toHaveBeenCalled();
  });

  it("refuses a malformed v7 resolution before planning, naming the field", async () => {
    const importId = await previewedImport();
    vi.mocked(importPlan.planImport).mockClear();
    const answer = await call("backup.import.plan", {
      importId,
      resolution: { ...v7, selection: { mode: "everything" } },
    });
    expect(answer.error).toEqual({ code: "plan_failed", message: 'backup: selection.mode must be "all" or "some"' });
    expect(vi.mocked(importPlan.planImport)).not.toHaveBeenCalled();
  });
});

describe("the audit actor", () => {
  it("uses the signed-in admin on restore calls, and falls back to principal then unknown on non-secret exports", async () => {
    const signedIn = await call("backup.import.create", undefined, {
      deviceId: "signed-in-device",
      actor: "principal-1",
    });
    expect(signedIn.ok).toBe(true);
    const importId = (signedIn.payload as { importId: string }).importId;
    expect(registry.getImport(importId)?.createdBy).toBe("operator-5");

    const unsigned = await call("backup.import.create", undefined, { deviceId: null, actor: "principal-1" });
    expect(unsigned.ok).toBe(false);
    expect(unsigned.error?.code).toBe("sign_in_required");

    const nonAdmin = await call("backup.import.create", undefined, {
      deviceId: "member-device",
      scopes: ["operator.admin"],
    });
    expect(nonAdmin.ok).toBe(false);
    expect(nonAdmin.error?.code).toBe("browser_operator_required");

    await call("backup.import.cancel", { importId }, { deviceId: "signed-in-device" });
    expect(listAudit(10, 0, { action: "import.cancel" })[0]?.actor).toBe("operator-5");

    const exportSignedIn = await call(
      "backup.export.start",
      { scope: { kind: "global" }, selection: { skills: "all" } },
      { deviceId: "signed-in-device", actor: "principal-1" },
    );
    const exportPrincipal = await call(
      "backup.export.start",
      { scope: { kind: "global" }, selection: { skills: "all" } },
      { actor: "principal-1" },
    );
    const exportNobody = await call("backup.export.start", {
      scope: { kind: "global" },
      selection: { skills: "all" },
    });
    const exportCreatedBy = (answer: Answer) =>
      registry.getExport((answer.payload as { exportId: string }).exportId)?.createdBy;
    expect(exportCreatedBy(exportSignedIn)).toBe("operator-5");
    expect(exportCreatedBy(exportPrincipal)).toBe("principal-1");
    expect(exportCreatedBy(exportNobody)).toBe("unknown");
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
    expect(rec?.createdBy).toBe("operator-5");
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
    expect(audit[0].actor).toBe("operator-5");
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
  type Entry = { id: number; at: number; action: string; targetId: string };

  async function deleteExports(count: number, start: number): Promise<void> {
    const realNow = Date.now;
    try {
      let t = start;
      Date.now = () => (t += 1000);
      for (let i = 0; i < count; i++) {
        seedExportRecord(`exp-${i}`, {});
        await call("backup.export.delete", { exportId: `exp-${i}` }, { actor: "operator-1" });
      }
    } finally {
      Date.now = realNow;
    }
  }

  it("pages newest first, fifty at a time by default, every entry exactly once", async () => {
    await deleteExports(105, 7_000_000);
    const pages = await walkPages<Entry>("backup.audit.list", {});
    expect(pages.map((page) => page.items.length)).toEqual([50, 50, 5]);
    expect(pages.map((page) => page.total)).toEqual([105, 105, 105]);
    const targets = pages.flatMap((page) => page.items.map((entry) => entry.targetId));
    expect(targets[0]).toBe("exp-104");
    expect(targets.at(-1)).toBe("exp-0");
    expect(new Set(targets).size).toBe(105);
  });

  it("does not repeat an entry when one is written between two pages", async () => {
    await deleteExports(4, 8_000_000);
    const first = (await call("backup.audit.list", { limit: 2 })).payload as PageAnswer<Entry>;
    expect(first.items.map((entry) => entry.targetId)).toEqual(["exp-3", "exp-2"]);
    seedExportRecord("exp-late", {});
    await call("backup.export.delete", { exportId: "exp-late" }, { actor: "operator-1" });
    // An offset of two would now serve exp-2 a second time.
    const second = (await call("backup.audit.list", { limit: 2, cursor: first.nextCursor })).payload as PageAnswer<Entry>;
    expect(second.items.map((entry) => entry.targetId)).toEqual(["exp-1", "exp-0"]);
    expect(second.nextCursor).toBeNull();
  });

  it("passes the action and targetId filters through to the ledger, total included", async () => {
    seedReadyExport("exp-1");
    seedReadyExport("exp-2");
    await call("backup.export.delete", { exportId: "exp-1" }, { actor: "operator-1" });
    await call("backup.export.delete", { exportId: "exp-2" }, { actor: "operator-1" });

    const filtered = await call("backup.audit.list", {
      action: "export.delete",
      targetId: "exp-1",
    });
    const page = filtered.payload as PageAnswer<Entry>;
    expect(page.items.map((e) => e.targetId)).toEqual(["exp-1"]);
    expect(page.total).toBe(1);

    // Control: without the filter both deletes come back.
    const unfiltered = await call("backup.audit.list");
    expect((unfiltered.payload as PageAnswer<Entry>).items).toHaveLength(2);
  });

  it("answers a cursor from another list with invalid_cursor", async () => {
    seedSkill("second-skill");
    const candidates = await call("backup.export.candidates", { type: "skill", scope: { kind: "global" }, limit: 1 });
    const candidateCursor = (candidates.payload as PageAnswer<unknown>).nextCursor;
    expect(candidateCursor).toEqual(expect.any(String));
    expect((await call("backup.audit.list", { cursor: candidateCursor })).error?.code).toBe("invalid_cursor");
  });
});

describe("the scheduled-task adapter the gateway installs once", () => {
  // The backup layer cannot list or restore scheduled tasks without it, and a
  // call that arrives before one is installed must say so by name rather than
  // answer an empty list (an empty list reads to an operator as "this instance
  // has no tasks").
  it("refuses by name while nothing has installed one", () => {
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

  it("serves the fresh check of a fresh gateway with no export call before it", async () => {
    // The gateway installs it as it builds its cron service (server-cron.test.ts
    // pins that); no backup call has run on this gateway yet.
    installBackupAdapters({ scheduledTasks: fakeCron });
    const fresh = await checkFresh();
    expect(fresh.fresh).toBe(false);
    expect(fresh.fresh ? [] : fresh.findings).toContainEqual(
      expect.objectContaining({ area: { kind: "entity", entityType: "scheduledTask" }, count: 1 }),
    );
  });

  it("is never installed, or needed, from a handler's call context", async () => {
    installBackupAdapters({ scheduledTasks: fakeCron });
    // Handlers that once installed it from their context replace nothing now.
    await call("backup.import.preview", { importId: "nope" });
    await call("backup.export.counts", { scope: { kind: "global" } });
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

    // The set's plain-language note is offered with it, under the same rules.
    expect(
      serveFilePath.mock.calls.some((callArgs) => (callArgs[1] as { filename: string }).filename.endsWith("-info.txt")),
    ).toBe(true);
    for (const callArgs of serveFilePath.mock.calls) {
      const options = callArgs[1] as ServeFileOptions & { filename: string };
      // The parts, the prepared-set manifest offered as the set's last link, and the note.
      expect(options.contentType).toBe(
        options.filename.endsWith(".master-manifest.json")
          ? "application/json"
          : options.filename.endsWith("-info.txt")
            ? "text/plain; charset=utf-8"
            : "application/zip",
      );
      expect(options.ttlMinutes).toBe(24 * 60);
      expect(options.maxTtlMinutes).toBe(24 * 60);
      // Runtime-created: the part goes when its serve ends (#856).
      expect(options.ownsFile).toBe(true);
    }
  });
});
