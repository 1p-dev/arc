/**
 * The move between two instances, through the real transfer component on
 * loopback: the old instance's code, listing and prepared parts; the new
 * instance's pull into its import staging.
 *
 * Two instances in one process, each with its own component, `1p.db` and
 * staging, and its own HTTP listener; what they share is this process's
 * `orchestration.db`, where the old one keeps `backup_moves` rows and the new
 * one `backup_pulls` rows, which never collide. Lane 3's prepared set and
 * staging are fakes here with the exact interface `deps.ts` binds; the
 * signature, the claim, the listing, the offers, the ranges and the receipts
 * are the production code.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { setProcessPlayerOneAuthServiceForTest } from "../../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService } from "../../gateway/player-one-auth-service.js";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import { composeInstanceTransferPorts } from "../../instance-transfer-host/dispatch.js";
import { createInstanceTransfer, LIMITS, type InstanceTransferPorts } from "../../instance-transfer/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  orchestrationDataDir,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../../player-one-db/orchestration-store.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createProject, deleteProject, getProject, setProjectLink } from "../../projects/store.js";
import { VERSION } from "../../version.js";
import { startExport } from "../export.js";
import {
  MOVE_CODE_PREFIX,
  MOVE_CODE_TTL_MS,
  MOVE_LISTING_ROUTE_PREFIX,
  decodeMoveCode,
  encodeMoveCode,
  moveTargetSidePeerId,
  moveTransferPurpose,
  formatPartFileName,
  formatPreparedSetManifestFileName,
  type AuditActionV7,
  type ExportStatusResponse,
  type ManifestSummaryV7,
  type PreparedPartStatus,
} from "../full-contracts.js";
import { registerBackupGatewayMethods } from "../gateway.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "../import.js";
import { createImport, getImport, updateImportStatus } from "../registry.js";
import { buildImportStatusResponse } from "../restore-state.js";
import { moveKeyId, moveSigningKey, newMoveToken, signMoveRequest } from "./auth.js";
import { createBackupMove, resetBackupMoveForTests, type BackupMove } from "./consumer.js";
import { backupMoveDeps, configureBackupMoveDeps, type BackupMoveDeps, type PreparedSetEvent } from "./deps.js";
import { MoveSourceError } from "./errors.js";
import { moveSourceRef } from "./handles.js";
import { createBackupMoveListingHttpHandler } from "./listing-route.js";
import { MOVE_MAX_OPEN_FILES } from "./source.js";
import { MOVE_SENDING_HORIZON_MS, getMove, getPull } from "./store.js";
import { MOVE_PULL_MAX_OPEN_SETS, MovePullError } from "./target.js";

// The production seams' own bindings: lane 1's full backup and lane 2's fresh check.
const bound = vi.hoisted(() => ({
  startFullBackup: vi.fn(),
  checkFresh: vi.fn(async () => ({ fresh: true as const, checkedAt: "2026-09-30T00:00:00.000Z" })),
}));
vi.mock("../full-backup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../full-backup.js")>()),
  startFullBackup: bound.startFullBackup,
}));
vi.mock("../fresh-check.js", () => ({ checkFresh: bound.checkFresh }));
// The imports whose passphrase was forgotten, through to the real registry.
const forgotten = vi.hoisted(() => [] as string[]);
vi.mock("../import-unlock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../import-unlock.js")>();
  return {
    ...actual,
    forgetImportUnlock: (importId: string) => {
      forgotten.push(importId);
      actual.forgetImportUnlock(importId);
    },
  };
});

// A Dev build, so a pull can meet another Dev build of the same base.
vi.mock("../../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../version.js")>()),
  VERSION: "4.0.54-a2a.95e62ba04",
}));

const EXPORT_ID = "exp1";
const PASSWORD = "correct horse"; // secret-scan-ok: a test password, not a credential
const SUMMARY: ManifestSummaryV7 = {
  // This runtime's own version, so no test meets the version check unless it asks to.
  sourceRuntimeVersion: VERSION,
  sourceInstanceLabel: "Old",
  counts: { agent: 2, chat: 5 },
  restoredBytes: 1234,
  hasInstanceEntity: true,
  includesSecrets: false,
  encrypted: false,
};

type Clock = { now: number };
const cleanups: Array<() => Promise<void> | void> = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  await fsp.chmod(dir, 0o700);
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * Lane 3's prepared set, faked with its interface: parts on disk, a status in
 * the `backup.export.status` shape, and `confirmPartDelivered` doing what the
 * rolling window does (delete the part, then write the next).
 */
async function fakePreparedSet(
  contents: Buffer[],
  options: {
    rolling?: boolean;
    oversizePart?: number;
    encrypted?: boolean;
    summary?: Partial<ManifestSummaryV7> | null;
    phase?: ExportStatusResponse["phase"];
  } = {},
) {
  const encrypted = options.encrypted === true;
  const dir = await tempDir("move-source-parts-");
  const listeners = new Set<(event: PreparedSetEvent) => void>();
  const parts: PreparedPartStatus[] = [];
  const confirmed: number[] = [];
  let done = false;
  const write = async (n: number) => {
    const filename = formatPartFileName(EXPORT_ID, n, encrypted);
    await fsp.writeFile(path.join(dir, filename), contents[n - 1]);
    const reported = options.oversizePart === n ? LIMITS.fileBytes + 1 : contents[n - 1].length;
    parts.push({
      partNumber: n,
      filename,
      bytes: reported,
      sha256: sha256(contents[n - 1]),
      state: "ready",
      downloadUrl: null,
    });
    for (const listener of listeners) {
      listener({ kind: "partReady", exportId: EXPORT_ID, part: { ...parts[parts.length - 1] } });
    }
  };
  const finish = async () => {
    await fsp.writeFile(path.join(dir, formatPreparedSetManifestFileName(EXPORT_ID, encrypted)), '{"manifest":true}');
    done = true;
    for (const listener of listeners) {
      listener({
        kind: "complete",
        exportId: EXPORT_ID,
        partCount: parts.length,
        mode: options.rolling ? "rollingWindow" : "wholeSet",
      });
    }
  };
  if (options.rolling) {
    await write(1);
  } else {
    for (let n = 1; n <= contents.length; n++) {
      await write(n);
    }
    await finish();
  }
  const open = async (filename: string) => {
    const file = path.join(dir, filename);
    try {
      const handle = await fsp.open(file, "r");
      const bytes = (await handle.stat()).size;
      return { handle, filename, bytes, sha256: "" };
    } catch {
      return null;
    }
  };
  const preparedSet: BackupMoveDeps["preparedSet"] = {
    preparedSetStatus: async (exportId): Promise<ExportStatusResponse | null> =>
      exportId !== EXPORT_ID
        ? null
        : {
            exportId,
            status: done ? "ready" : "building",
            mode: options.rolling ? "rollingWindow" : "wholeSet",
            phase: options.phase ?? (done ? "done" : "waitingForDownload"),
            progress: { entitiesDone: 1, entitiesTotal: 1 },
            parts: parts.map((part) => ({ ...part })),
            manifestUrl: null,
            expiresAt: null,
            skipped: [],
            skippedCount: 0,
            warnings: [],
            warningCount: 0,
            error: null,
          },
    preparedSetSummary: (exportId) =>
      exportId === EXPORT_ID ? (options.summary === null ? null : { ...SUMMARY, ...options.summary }) : null,
    openPreparedPart: (_exportId, n) => open(formatPartFileName(EXPORT_ID, n, encrypted)),
    openPreparedSetManifest: () => open(formatPreparedSetManifestFileName(EXPORT_ID, encrypted)),
    subscribePreparedSet: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async confirmPartDelivered(_exportId, n) {
      confirmed.push(n);
      const part = parts.find((entry) => entry.partNumber === n);
      if (part && options.rolling) {
        // The window: the delivered part goes, and only then is the next one written.
        await fsp.rm(path.join(dir, part.filename), { force: true });
        part.state = "moved";
        if (n < contents.length) {
          await write(n + 1);
        } else {
          await finish();
        }
      } else if (part) {
        part.state = "moved";
      }
    },
    prepareFullBackup: async () => ({ exportId: EXPORT_ID }),
  };
  return {
    preparedSet,
    confirmed,
    dir,
    onDisk: () => fs.readdirSync(dir).filter((name) => name.includes("-part-")),
    /** What lane 3 says when the export is deleted, expires or fails. */
    discard: () => {
      for (const listener of listeners) {
        listener({ kind: "discarded", exportId: EXPORT_ID });
      }
    },
  };
}

/** Lane 3's import staging, faked: a part downloads into the import's own folder and is renamed beside it. */
async function fakeStaging(room: { bytes: number } = { bytes: Number.MAX_SAFE_INTEGER }) {
  const dir = await tempDir("move-target-staging-");
  const staged: string[] = [];
  /** Where each verified part was when it was handed over. */
  const receivedFrom: string[] = [];
  let next = 0;
  const staging: BackupMoveDeps["staging"] = {
    async createPullImport(actor) {
      const importId = `imp${++next}`;
      createImport(importId, actor);
      return { importId };
    },
    admitStagingBytes: async () => ({
      ok: true,
      reservation: { release: () => {}, revalidate: async () => ({ ok: true }) },
    }),
    checkImportFits: async (bytes) => (bytes <= room.bytes ? { ok: true } : { ok: false, detail: "no room" }),
    stagingFreeBytes: async () => room.bytes,
    async stageReceivedPart(importId, tempPath, nameHint) {
      await fsp.mkdir(path.join(dir, importId), { recursive: true });
      receivedFrom.push(tempPath);
      await fsp.rename(tempPath, path.join(dir, importId, nameHint));
      staged.push(nameHint);
      return { ok: true, filename: nameHint };
    },
    pullPartialsDir(importId) {
      const partials = path.join(dir, importId, ".incoming");
      fs.mkdirSync(partials, { recursive: true, mode: 0o700 });
      return partials;
    },
  };
  return { staging, staged, receivedFrom, dir };
}

type Side = {
  name: string;
  origin: string;
  peerId: string;
  /** The component's own temp root, where A2A's partials go. */
  tempRoot: string;
  move: BackupMove;
  shared: SharedInstanceTransfer;
  audit: Array<{ action: AuditActionV7; details: Record<string, unknown> | undefined }>;
};

/**
 * A side's own tick timer never fires here: every test drives `tick` itself
 * (`until(..., next.move.tick)`). The timer would outlive its test, because
 * the cleanup stops it and then cancels the sets still open, and that cancel
 * raises an event that arms it again. The orchestration db is one global, so
 * the next test's pulls are the ones such a timer polls, signed with the
 * dead test's frozen clock. Once that test has run for more than a minute
 * (the 201-part pull does, on a loaded lane) the old instance refuses the
 * stale signature as `invalid_code`, and the pull ends refused for a reason
 * of its own test never gave it.
 */
const SIDE_TICK_MS = 60 * 60 * 1000;

async function startSide(
  name: string,
  deps: Partial<BackupMoveDeps>,
  clock: Clock,
  options: { publicAddress?: boolean } = {},
): Promise<Side> {
  const root = await tempDir(`move-${name}-`);
  const db = new DatabaseSync(path.join(root, "1p.db"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  migratePlayerOneDb(db);
  const tempRoot = path.join(root, "temp");
  await fsp.mkdir(tempRoot, { mode: 0o700 });
  const audit: Side["audit"] = [];
  const fullDeps: BackupMoveDeps = {
    preparedSet: deps.preparedSet ?? (await fakePreparedSet([])).preparedSet,
    staging: deps.staging ?? (await fakeStaging()).staging,
    verifyReauth: async (proof) =>
      (proof as { password?: string } | undefined)?.password === PASSWORD
        ? { ok: true, userId: "operator" }
        : { ok: false, code: "reauth_failed", message: "wrong password" },
    actorOf: async () => "operator",
    readAgeHeaderBase64: deps.readAgeHeaderBase64 ?? (async () => null),
    isImportUnlocked: deps.isImportUnlocked ?? (async () => false),
    freshCheck: deps.freshCheck ?? (async () => ({ fresh: true, checkedAt: new Date().toISOString() })),
    replacedBuiltIns:
      deps.replacedBuiltIns ??
      (async () => ({ agents: ["Main"], memorySpaces: ["main-mem"], contactLists: ["Main"], workspaces: [] })),
    audit: (_actor, action, _target, details) => audit.push({ action, details }),
  };
  let side: Side | undefined;
  const move = createBackupMove({
    shared: () => side?.shared ?? null,
    deps: () => fullDeps,
    now: () => clock.now,
    tickMs: SIDE_TICK_MS,
  });
  const listing = createBackupMoveListingHttpHandler(() => move);
  let component: ReturnType<typeof createInstanceTransfer> | undefined;
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.url?.startsWith(MOVE_LISTING_ROUTE_PREFIX)) {
        return listing(req, res);
      }
      return (await component?.handleRequest(req, res)) ?? false;
    })().then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const peerId = `${name}-peer-0000`;
  // The primary consumer stands in for A2A: nothing of the move ever reaches it.
  const primary: InstanceTransferPorts = {
    localPeerId: () => peerId,
    publicBaseUrl: () => (options.publicAddress === false ? null : origin),
    verifyRequest: async () => ({ ok: false }),
    signedFetch: async () => {
      throw new Error("the primary is never asked");
    },
    mayServe: async () => false,
    openSource: async () => ({ ok: false, reason: "content_missing" }),
    admitStorage: async () => ({ ok: false, reason: "storage_refused" }),
    publish: async () => ({ ok: false, reason: "destination_unavailable" }),
    onEvent: () => {},
  };
  component = createInstanceTransfer(
    composeInstanceTransferPorts(primary, () => [move.consumer]),
    {
      db,
      tempRoot,
      allowLoopbackHttp: true,
    },
  );
  side = {
    name,
    origin,
    peerId,
    tempRoot,
    move,
    audit,
    shared: {
      component,
      localPeerId: peerId,
      publicBaseUrl: () => primary.publicBaseUrl(),
      allowLoopbackHttp: true,
    },
  };
  move.consumer.bind?.(side.shared);
  const built = component;
  cleanups.push(async () => {
    move.stop();
    for (const set of built.list({ active: true })) {
      await built.cancel(set.setId);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
  return side;
}

/**
 * Waits for `condition`, ticking between looks. `ms` is the dev box's bound,
 * widened by the lane's scale: the 201-part pull takes 38 s on the dev box
 * and took 105 s on two contended cores, past its 100 s bound, so the wait is
 * for the work to finish rather than a race against the machine's speed.
 */
async function until(
  what: string,
  condition: () => boolean | Promise<boolean>,
  tick?: () => Promise<void>,
  ms = 20_000,
) {
  const deadline = Date.now() + scaleTestTimeout(ms);
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await tick?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const reauth = { password: PASSWORD };

beforeEach(async () => {
  const dir = await tempDir("move-orchestration-");
  setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
  getOrchestrationDb();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("issuing a code", () => {
  it("encodes this instance's address, identity and export, and keeps only a derived key", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, clock);

    const issued = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    expect(issued.code.startsWith(MOVE_CODE_PREFIX)).toBe(true);
    expect(issued.expiresAt).toBe(new Date(clock.now + MOVE_CODE_TTL_MS).toISOString());
    const decoded = decodeMoveCode(issued.code, { allowLoopbackHttp: true });
    if (!decoded.ok) {
      throw new Error(decoded.error);
    }
    expect(decoded.fields).toMatchObject({ origin: old.origin, sourcePeerId: old.peerId, exportId: EXPORT_ID });

    const row = getMove(EXPORT_ID);
    expect(row?.keyId).toBe(moveKeyId(decoded.fields.secret));
    expect(row?.signingKey).toBe(moveSigningKey(decoded.fields.secret).toString("hex"));
    // Neither the code nor its secret is stored or audited.
    const everything = JSON.stringify({ row, audit: old.audit });
    expect(everything).not.toContain(decoded.fields.secret);
    expect(everything).not.toContain(issued.code);
    expect(old.audit.map((entry) => entry.action)).toEqual(["move.issue"]);
  });

  it("asks for the password again", async () => {
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, { now: Date.now() });
    await expect(
      old.move.source.issue({ exportId: EXPORT_ID, reauth: { password: "nope" } }, null),
    ).rejects.toMatchObject({ code: "reauth_failed" });
    expect(getMove(EXPORT_ID)).toBeNull();
  });

  it("is refused, and Move offered as unavailable, when this instance has no public address", async () => {
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, { now: Date.now() }, { publicAddress: false });
    expect(old.move.source.availability()).toEqual({
      available: false,
      refusal: "no_public_address",
      maxPartBytes: LIMITS.fileBytes,
    });
    await expect(old.move.source.issue({ exportId: EXPORT_ID, reauth }, null)).rejects.toMatchObject({
      code: "no_public_address",
    });
  });

  it("refuses by name a backup with a part over the transfer ceiling, and points to the download", async () => {
    const { preparedSet } = await fakePreparedSet([Buffer.from("one"), Buffer.from("two")], { oversizePart: 2 });
    const old = await startSide("old", { preparedSet }, { now: Date.now() });
    const refused = await old.move.source
      .issue({ exportId: EXPORT_ID, reauth }, null)
      .then(() => null)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MoveSourceError);
    expect(refused).toMatchObject({
      code: "part_too_large",
      detail: { partNumber: 2, bytes: LIMITS.fileBytes + 1 },
    });
    expect((refused as Error).message).toMatch(/Part 2 .*Download the backup instead/);
  });

  it("refuses a prepared export packed on another build, or with no recorded build", async () => {
    for (const summary of [
      { sourceRuntimeVersion: "4.0.53" },
      { sourceRuntimeVersion: "4.0.54-a2a.b42ba742a" },
      { sourceRuntimeVersion: "999.0.0" },
      null,
    ]) {
      const { preparedSet } = await fakePreparedSet([Buffer.from("one")], { summary });
      const old = await startSide("old", { preparedSet }, { now: Date.now() });
      for (const attempt of [
        () => old.move.source.issue({ exportId: EXPORT_ID, reauth }, null),
        () => old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "operator" }),
      ]) {
        const refused = await attempt()
          .then(() => null)
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(MoveSourceError);
        expect(refused).toMatchObject({
          code: "built_on_other_version",
          message: "This backup was made before the update; make a new one.",
        });
      }
      expect(getMove(EXPORT_ID)).toBeNull();
      expect(old.audit).toEqual([]);
    }
  });

  it("allows a fresh move whose export is still preparing without a summary yet, but refuses an explicit exportId in that state", async () => {
    const { preparedSet } = await fakePreparedSet([], { summary: null, phase: "preparing" });
    const old = await startSide("old", { preparedSet }, { now: Date.now() });

    // An explicit exportId with no summary is refused: it may predate an update.
    await expect(old.move.source.issue({ exportId: EXPORT_ID, reauth }, null)).rejects.toMatchObject({
      code: "built_on_other_version",
      message: "This backup was made before the update; make a new one.",
    });
    await expect(old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "operator" })).rejects.toMatchObject({
      code: "built_on_other_version",
      message: "This backup was made before the update; make a new one.",
    });
    expect(getMove(EXPORT_ID)).toBeNull();

    // Issuing without an exportId starts preparing a brand-new export on this build before sizing writes its summary.
    const issued = await old.move.source.issue({ includeSecrets: false, reauth }, null);
    expect(issued.exportId).toBe(EXPORT_ID);
    expect(issued.code.startsWith(MOVE_CODE_PREFIX)).toBe(true);
    expect(getMove(EXPORT_ID)).not.toBeNull();
  });
});

describe("pulling", () => {
  it("moves a whole set part by part, and every receipt reaches the prepared set", async () => {
    const clock = { now: Date.now() };
    const contents = [Buffer.alloc(3 * 1024 * 1024 + 17, 7), Buffer.from("second part"), Buffer.alloc(0)];
    const prepared = await fakePreparedSet(contents);
    const target = await fakeStaging();
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", { staging: target.staging }, clock);

    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const started = await next.move.puller.start({ code, reauth }, null);
    const claim = getPull("imp1")?.claim ?? "";
    expect(started).toEqual({
      importId: "imp1",
      summary: SUMMARY,
      encrypted: false,
      sourceHost: new URL(old.origin).host,
    });
    expect(getMove(EXPORT_ID)).toMatchObject({
      claimedByPeerId: next.peerId,
      claimedByLabel: new URL(next.origin).host,
    });
    expect(await next.move.puller.confirm("imp1")).toEqual({ confirmed: true });

    await until("the pull to finish", () => next.move.puller.status("imp1")?.state === "pulled", next.move.tick);
    for (const [index, bytes] of contents.entries()) {
      const staged = await fsp.readFile(path.join(target.dir, "imp1", formatPartFileName(EXPORT_ID, index + 1, false)));
      expect(staged.equals(bytes)).toBe(true);
    }
    expect(
      fs.readFileSync(path.join(target.dir, "imp1", formatPreparedSetManifestFileName(EXPORT_ID, false)), "utf8"),
    ).toBe('{"manifest":true}');
    expect(next.move.puller.status("imp1")?.parts.map((part) => [part.partNumber, part.state])).toEqual([
      [1, "received"],
      [2, "received"],
      [3, "received"],
    ]);
    // Every part downloaded inside its import's staging, never in the temp folder the component shares with A2A.
    expect(target.receivedFrom).toHaveLength(contents.length + 1);
    for (const from of target.receivedFrom) {
      expect(path.dirname(from)).toBe(fs.realpathSync(path.join(target.dir, "imp1", ".incoming")));
    }
    expect(fs.readdirSync(next.tempRoot)).toEqual([]);
    // The Restore tab reads where the parts came from off the pull's row: the code's host, which it proves.
    expect((await buildImportStatusResponse(getImport("imp1")!)).sourceHost).toBe(new URL(old.origin).host);
    createImport("upload1", "operator");
    expect(await buildImportStatusResponse(getImport("upload1")!)).not.toHaveProperty("sourceHost");

    // The old instance hears each receipt and tells the prepared set.
    await until(
      "every receipt",
      async () => (await old.move.source.status(EXPORT_ID))?.state === "done",
      next.move.tick,
    );
    expect(prepared.confirmed.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
    const status = await old.move.source.status(EXPORT_ID);
    expect(status).toMatchObject({ partsConfirmed: 3, partsTotal: 3, refusal: null, refusalDetail: null });
    expect(status?.parts.map((part) => part.state)).toEqual(["confirmed", "confirmed", "confirmed"]);
    expect(old.audit.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(["move.issue", "move.claim", "move.part"]),
    );

    // Done: the old instance serves none of it again, even to the claimed code with its claim.
    const decoded = decodeMoveCode(code, { allowLoopbackHttp: true });
    if (!decoded.ok) {
      throw new Error(decoded.error);
    }
    const secret = decoded.fields.secret; // secret-scan-ok: the test's own freshly issued code
    const [offer] = await listingOffers(old, secret, claim, clock);
    const fileUrl = new URL("f/0", offer.manifestUrl).toString();
    await until("serving to end", async () => (await signedFileGet(fileUrl, secret, claim, clock)).status === 403);
    expect((await old.move.source.status(EXPORT_ID))?.state).toBe("done");

    // And the new instance forgets the code's key and its claim once no receipt still needs them.
    await until(
      "the key to be forgotten",
      () => getPull("imp1")?.signingKey === "" && getPull("imp1")?.claim === "",
      next.move.tick,
    );
    expect(next.move.puller.status("imp1")?.state).toBe("pulled");
    expect(next.move.puller.needsTicks()).toBe(false);
  });

  it("completes a backup of more than 200 parts, whose sets pass one listing of the component", async () => {
    const clock = { now: Date.now() };
    const contents = Array.from({ length: 201 }, (_, index) => Buffer.from(`part ${index + 1}`));
    const prepared = await fakePreparedSet(contents);
    const target = await fakeStaging();
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", { staging: target.staging }, clock);

    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    await next.move.puller.confirm(importId);
    await until(
      "the pull to finish",
      () => next.move.puller.status(importId)?.state === "pulled",
      next.move.tick,
      100_000,
    );
    expect(getPull(importId)?.listing?.offers).toHaveLength(201);
    expect(target.staged).toHaveLength(202);
    await until(
      "every receipt",
      async () => (await old.move.source.status(EXPORT_ID))?.state === "done",
      next.move.tick,
      100_000,
    );
    expect(await old.move.source.status(EXPORT_ID)).toMatchObject({ partsConfirmed: 201, partsTotal: 201 });
  });

  it("keeps at most a few of a pull's sets open at once, and still moves every part", async () => {
    const clock = { now: Date.now() };
    const contents = Array.from({ length: 10 }, (_, index) => Buffer.from(`part ${index + 1}`));
    const prepared = await fakePreparedSet(contents);
    const target = await fakeStaging();
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", { staging: target.staging }, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    // Every part offered on the old instance before the new one asks, and nothing asks on its own.
    next.move.stop();
    await old.move.source.offerReady(EXPORT_ID);
    await next.move.puller.confirm(importId);
    await next.move.puller.pollAll();
    const inbound = () => next.shared.component.list({ direction: "inbound", summary: true });
    await until("the first accepts", () => inbound().length >= MOVE_PULL_MAX_OPEN_SETS);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Ten parts and a manifest listed; one pass takes only as many as may be open at once.
    expect(getPull(importId)?.listing?.offers).toHaveLength(10);
    expect(inbound()).toHaveLength(MOVE_PULL_MAX_OPEN_SETS);

    await until(
      "the pull to finish",
      () => next.move.puller.status(importId)?.state === "pulled",
      async () => {
        const open = inbound().filter((set) => set.state === "offered" || set.state === "fetching");
        expect(open.length).toBeLessThanOrEqual(MOVE_PULL_MAX_OPEN_SETS);
        await next.move.tick();
      },
    );
    expect(target.staged).toHaveLength(11);
  });

  it("follows a rolling window: each receipt deletes its part, and only then is the next one written", async () => {
    const clock = { now: Date.now() };
    const contents = [Buffer.from("part one"), Buffer.from("part two"), Buffer.from("part three")];
    const prepared = await fakePreparedSet(contents, { rolling: true });
    const target = await fakeStaging();
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", { staging: target.staging }, clock);

    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    expect(prepared.onDisk()).toEqual([formatPartFileName(EXPORT_ID, 1, false)]);
    await next.move.puller.confirm(importId);

    await until("the pull to finish", () => next.move.puller.status(importId)?.state === "pulled", next.move.tick);
    expect(prepared.confirmed).toEqual([1, 2, 3]);
    // Every delivered part is gone from the old instance.
    expect(prepared.onDisk()).toEqual([]);
    expect(target.staged.toSorted()).toEqual(
      [
        formatPartFileName(EXPORT_ID, 1, false),
        formatPartFileName(EXPORT_ID, 2, false),
        formatPartFileName(EXPORT_ID, 3, false),
        formatPreparedSetManifestFileName(EXPORT_ID, false),
      ].toSorted(),
    );
  });

  it("carries an encrypted backup's first age header in the listing, kept once part 1 has moved", async () => {
    const clock = { now: Date.now() };
    const header = Buffer.from("age-encryption.org/v1\n-> scrypt salt 18\nbody\n--- mac\n");
    const contents = [Buffer.concat([header, Buffer.from("ciphertext one")]), Buffer.from("ciphertext two")];
    const prepared = await fakePreparedSet(contents, { rolling: true, encrypted: true });
    const target = await fakeStaging();
    // Lane 4 owns reading the header; its seam is handed the part's open descriptor.
    const readAgeHeaderBase64 = async (handle: fsp.FileHandle) => {
      const bytes = Buffer.alloc(header.length);
      await handle.read(bytes, 0, bytes.length, 0);
      return bytes.toString("base64");
    };
    const old = await startSide("old", { preparedSet: prepared.preparedSet, readAgeHeaderBase64 }, clock);
    let unlocked = false;
    const next = await startSide("new", { staging: target.staging, isImportUnlocked: async () => unlocked }, clock);

    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const started = await next.move.puller.start({ code, reauth }, null);
    expect(started.encrypted).toBe(true);
    expect(getPull(started.importId)?.listing?.ageHeaderBase64).toBe(header.toString("base64"));

    // Not a byte moves before the passphrase checks against that header (lane 4's unlock).
    await expect(next.move.puller.confirm(started.importId)).rejects.toMatchObject({
      code: "passphrase_required",
    });
    unlocked = true;
    await next.move.puller.confirm(started.importId);

    await until(
      "the pull to finish",
      () => next.move.puller.status(started.importId)?.state === "pulled",
      next.move.tick,
    );
    // Part 1 is gone from the old instance, and its header is still what the listing says.
    expect(prepared.onDisk()).toEqual([]);
    expect(getMove(EXPORT_ID)?.ageHeader).toBe(header.toString("base64"));
    expect(getPull(started.importId)?.listing?.ageHeaderBase64).toBe(header.toString("base64"));
    expect(target.staged).toContain(formatPartFileName(EXPORT_ID, 1, true));
    expect(target.staged).toContain(formatPreparedSetManifestFileName(EXPORT_ID, true));
  });

  it("moves nothing, and consumes no part of a rolling window, until the operator confirms", async () => {
    const clock = { now: Date.now() };
    const prepared = await fakePreparedSet([Buffer.from("part one"), Buffer.from("part two")], { rolling: true });
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);

    for (let tick = 0; tick < 5; tick++) {
      await next.move.tick();
      await old.move.source.offerReady(EXPORT_ID);
    }
    expect(next.move.puller.status(importId)).toMatchObject({ state: "awaitingConfirmation", parts: [] });
    expect(prepared.confirmed).toEqual([]);
    expect(prepared.onDisk()).toEqual([formatPartFileName(EXPORT_ID, 1, false)]);
    expect((await next.move.puller.preview(importId))?.blockers).toEqual([]);

    await next.move.puller.confirm(importId);
    await until("the pull to finish", () => next.move.puller.status(importId)?.state === "pulled", next.move.tick);
    expect(prepared.confirmed).toEqual([1, 2]);
  });

  it("will not confirm while the version, space or fresh check fails, and shows them as the import's blockers", async () => {
    const clock = { now: Date.now() };
    // A newer old instance running 999.0.0 advertises its own build in the listing.
    const old = await fakeOldInstance((origin) =>
      listingFrom(origin, { summary: { ...SUMMARY, sourceRuntimeVersion: "999.0.0" } }),
    );
    const target = await fakeStaging({ bytes: 10 });
    const findings = [
      { area: { kind: "entity" as const, entityType: "chat" as const }, count: 12, examples: ["Plans"] },
    ];
    const next = await startSide(
      "new",
      { staging: target.staging, freshCheck: async () => ({ fresh: false as const, checkedAt: "now", findings }) },
      clock,
    );
    const { importId } = await next.move.puller.start({ code: old.code, reauth }, null);

    const preview = await next.move.puller.preview(importId);
    expect(preview).toMatchObject({ summary: { sourceRuntimeVersion: "999.0.0" }, fullRestore: true });
    // The built-in items here a full restore would replace, said on the confirm screen before a byte moves.
    expect(preview?.replacesBuiltIns).toEqual({
      agents: ["Main"],
      memorySpaces: ["main-mem"],
      contactLists: ["Main"],
      workspaces: [],
    });
    expect(preview?.blockers.map((blocker) => blocker.code)).toEqual(["too_new", "wont_fit", "not_fresh"]);
    expect(preview?.blockers[1]?.detail).toEqual({ neededBytes: expect.any(Number), freeBytes: 10 });
    expect(preview?.blockers[2]?.detail).toEqual({ findings });
    const refused = await next.move.puller.confirm(importId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MovePullError);
    expect(refused).toMatchObject({ code: "too_new" });
    expect((refused as MovePullError).blockers.map((blocker) => blocker.code)).toEqual([
      "too_new",
      "wont_fit",
      "not_fresh",
    ]);
    expect(next.move.puller.status(importId)?.state).toBe("awaitingConfirmation");
    expect(target.staged).toEqual([]);
    expect(next.shared.component.list({ active: true, summary: true })).toEqual([]);
  });

  it("does not call an older Dev build of the same base newer, whatever its hash", async () => {
    const clock = { now: Date.now() };
    // An old instance running another Dev build of the same base advertises that build in the listing.
    const old = await fakeOldInstance((origin) =>
      listingFrom(origin, { summary: { ...SUMMARY, sourceRuntimeVersion: "4.0.54-a2a.b42ba742a" } }),
    );
    const target = await fakeStaging({ bytes: 10_000_000 });
    const next = await startSide("new", { staging: target.staging }, clock);
    const { importId } = await next.move.puller.start({ code: old.code, reauth }, null);
    const preview = await next.move.puller.preview(importId);
    expect(preview?.blockers.map((blocker) => blocker.code)).not.toContain("too_new");
  });

  it("shows a check that cannot run as a blocker, and refuses to start the pull", async () => {
    const clock = { now: Date.now() };
    const prepared = await fakePreparedSet([Buffer.from("one")]);
    const target = await fakeStaging({ bytes: 10_000_000 });
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide(
      "new",
      {
        staging: {
          ...target.staging,
          checkImportFits: async () => {
            throw new Error("statfs failed");
          },
        },
        freshCheck: async () => {
          throw new Error("scheduled-task backup adapter is unavailable");
        },
      },
      clock,
    );
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);

    // The import's status still answers, with the checks that could not run as its blockers.
    const preview = await next.move.puller.preview(importId);
    expect(preview?.blockers).toEqual([
      { code: "check_failed", detail: { check: "space", message: "statfs failed" } },
      { code: "check_failed", detail: { check: "fresh", message: "scheduled-task backup adapter is unavailable" } },
    ]);
    expect(preview?.fresh).toBeNull();
    // Start pulling is refused: nothing moves, the pull still waits.
    const refused = await next.move.puller.confirm(importId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MovePullError);
    expect(refused).toMatchObject({ code: "check_failed" });
    expect(next.move.puller.status(importId)?.state).toBe("awaitingConfirmation");
    expect(prepared.confirmed).toEqual([]);
  });

  it("ends the pull when its import is cancelled", async () => {
    const clock = { now: Date.now() };
    const prepared = await fakePreparedSet([Buffer.from("one"), Buffer.from("two")], { rolling: true });
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    await next.move.puller.confirm(importId);

    updateImportStatus(importId, "cancelled");
    await next.move.tick();
    expect(next.move.puller.status(importId)?.state).toBe("failed");
    expect(getImport(importId)?.status).toBe("cancelled");
    // A pull that has ended stays ended.
    await next.move.tick();
    expect(next.move.puller.status(importId)?.state).toBe("failed");
  });

  it("ends a pull awaiting confirmation when its import is cancelled, and forgets the code's key at once", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    expect(getPull(importId)).toMatchObject({ state: "awaitingConfirmation" });
    expect(getPull(importId)?.signingKey).not.toBe("");

    updateImportStatus(importId, "cancelled");
    next.move.puller.importCancelled(importId);
    expect(getPull(importId)).toMatchObject({ state: "failed", signingKey: "", claim: "" });
    expect(next.move.puller.needsTicks()).toBe(false);
    await expect(next.move.puller.confirm(importId)).rejects.toMatchObject({ code: "failed" });
  });

  it("is ended by backup.import.cancel itself, before anything was confirmed", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    cleanups.push(() => resetBackupMoveForTests());
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? { id: "admin-1", username: "admin", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", isSeedUser: true }
          : null,
    } as unknown as PlayerOneAuthService);
    cleanups.push(() => setProcessPlayerOneAuthServiceForTest(undefined));
    const handlers = new Map<
      string,
      (ctx: {
        params?: Record<string, unknown>;
        respond: () => void;
        client?: Record<string, unknown>;
      }) => Promise<void>
    >();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const respond = vi.fn();
    await handlers.get("backup.import.cancel")!({
      params: { importId },
      respond,
      client: { connect: { scopes: ["operator.admin"], device: { id: "admin-browser" } } },
    });
    expect(respond).toHaveBeenCalledWith(true, { ok: true });
    expect(getImport(importId)?.status).toBe("cancelled");
    expect(getPull(importId)).toMatchObject({ state: "failed", signingKey: "", claim: "" });
  });

  it("refuses this instance's own code as a self transfer, on both ends", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);

    await expect(old.move.puller.start({ code, reauth }, null)).rejects.toMatchObject({
      code: "own_code",
    });
    expect(getMove(EXPORT_ID)?.claimDigest).toBeNull();

    // The old instance refuses it too, before claiming, whoever asks with its own identity.
    const decoded = decodeMoveCode(code, { allowLoopbackHttp: true });
    if (!decoded.ok) {
      throw new Error(decoded.error);
    }
    const url = `${old.origin}${MOVE_LISTING_ROUTE_PREFIX}${EXPORT_ID}`;
    const response = await fetch(url, {
      headers: signMoveRequest({
        key: moveSigningKey(decoded.fields.secret),
        keyId: moveKeyId(decoded.fields.secret),
        method: "GET",
        url,
        claim: newMoveToken(),
        puller: { peerId: old.peerId, label: null },
        now: clock.now,
      }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "own_code" });
    expect(getMove(EXPORT_ID)?.claimDigest).toBeNull();
  });

  it("refuses a code after its hour, and a code another instance has already claimed", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, clock);
    const first = await startSide("first", {}, clock);
    const second = await startSide("second", {}, clock);

    const late = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    clock.now += MOVE_CODE_TTL_MS + 1;
    await expect(first.move.puller.start({ code: late.code, reauth }, null)).rejects.toMatchObject({
      code: "expired",
    });
    expect((await old.move.source.status(EXPORT_ID))?.state).toBe("expired");

    const fresh = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    await first.move.puller.start({ code: fresh.code, reauth }, null);
    await expect(second.move.puller.start({ code: fresh.code, reauth }, null)).rejects.toMatchObject({
      code: "already_claimed",
    });
    // A second holder of the code learns only that it was claimed, not that it was later revoked.
    await old.move.source.revoke(EXPORT_ID, "operator");
    await expect(second.move.puller.start({ code: fresh.code, reauth }, null)).rejects.toMatchObject({
      code: "already_claimed",
    });
    // The superseded code no longer authenticates at all.
    await expect(second.move.puller.start({ code: late.code, reauth }, null)).rejects.toMatchObject({
      code: "invalid_code",
    });
  });

  it("refuses what is not a move code before anything is claimed", async () => {
    const next = await startSide("new", {}, { now: Date.now() });
    const refused = await next.move.puller
      .start({ code: "player-one-move-1.garbage", reauth }, null)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MovePullError);
    expect(refused).toMatchObject({ code: "invalid_code" });
  });
});

/** An old instance that answers the listing route with whatever a test hands it, and nothing else. */
async function fakeOldInstance(listing: (origin: string) => unknown) {
  let origin = "";
  const server: Server = createServer((req, res) => {
    if (!req.url?.startsWith(MOVE_LISTING_ROUTE_PREFIX)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(listing(origin)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const sourcePeerId = "fake-old-peer";
  const code = encodeMoveCode(
    { origin, sourcePeerId, exportId: EXPORT_ID, secret: newMoveToken() }, // secret-scan-ok: a random test secret
    { allowLoopbackHttp: true },
  );
  return { origin, code, sourcePeerId };
}

const setIdFor = (n: number) => n.toString(16).padStart(64, "0");
function offerFrom(origin: string, n: number, over: Record<string, unknown> = {}) {
  const setId = setIdFor(n);
  return {
    v: 1,
    setId,
    manifestUrl: `${origin}/__files__/xfer_${setId}/manifest`,
    manifestSha256: "a".repeat(64),
    fileCount: 1,
    totalBytes: 10,
    ...over,
  };
}
function listingFrom(origin: string, over: Record<string, unknown> = {}) {
  return {
    v: 1,
    exportId: EXPORT_ID,
    mode: "wholeSet",
    complete: false,
    encrypted: false,
    ageHeaderBase64: null,
    summary: SUMMARY,
    offers: [{ part: 1, offer: offerFrom(origin, 1) }],
    manifestOffer: null,
    ...over,
  };
}

describe("what the old instance's listing may say", () => {
  it("keeps only the checked fields of a sound listing", async () => {
    const old = await fakeOldInstance((origin) =>
      listingFrom(origin, {
        extra: "dropped",
        summary: { ...SUMMARY, extra: { nested: true } },
        offers: [{ part: 1, offer: { ...offerFrom(origin, 1), extra: "dropped" }, extra: "dropped" }],
      }),
    );
    const next = await startSide("new", {}, { now: Date.now() });
    const started = await next.move.puller.start({ code: old.code, reauth }, null);
    expect(started.summary).toEqual(SUMMARY);
    expect(started.sourceHost).toBe(new URL(old.origin).host);
    const listing = getPull(started.importId)?.listing;
    expect(Object.keys(listing ?? {}).toSorted()).toEqual(
      [
        "v",
        "exportId",
        "mode",
        "complete",
        "encrypted",
        "ageHeaderBase64",
        "summary",
        "offers",
        "manifestOffer",
      ].toSorted(),
    );
    expect(listing?.offers).toEqual([{ part: 1, offer: offerFrom(old.origin, 1) }]);
  });

  it.each([
    [
      "a set of more than one file",
      (o: string) => ({ offers: [{ part: 1, offer: offerFrom(o, 1, { fileCount: 2 }) }] }),
    ],
    [
      "one set id for two parts",
      (o: string) => ({
        offers: [
          { part: 1, offer: offerFrom(o, 1) },
          { part: 2, offer: offerFrom(o, 1) },
        ],
      }),
    ],
    ["the manifest under a part's set id", (o: string) => ({ manifestOffer: offerFrom(o, 1) })],
    [
      "an offer that fails the component's own check",
      (o: string) => ({ offers: [{ part: 1, offer: offerFrom(o, 1, { v: 2 }) }] }),
    ],
    ["a part on another origin", () => ({ offers: [{ part: 1, offer: offerFrom("http://127.0.0.2:9", 1) }] })],
    [
      "a part over the transfer ceiling",
      (o: string) => ({ offers: [{ part: 1, offer: offerFrom(o, 1, { totalBytes: LIMITS.fileBytes + 1 }) }] }),
    ],
    ["a version that is not text", () => ({ summary: { ...SUMMARY, sourceRuntimeVersion: { toString: "x" } } })],
    ["a label with control characters", () => ({ summary: { ...SUMMARY, sourceInstanceLabel: "Old\u0007" } })],
    ["counts under strange names", () => ({ summary: { ...SUMMARY, counts: { "__proto__ ": 1 } } })],
    ["restored bytes that are not a count", () => ({ summary: { ...SUMMARY, restoredBytes: "1234" } })],
    ["an age header that is not base64", () => ({ ageHeaderBase64: "<script>" })],
    [
      "a part number past what a backup may have, which staging would refuse",
      (o: string) => ({ offers: [{ part: 1001, offer: offerFrom(o, 1) }] }),
    ],
  ])("refuses %s before anything is claimed here", async (_what, change) => {
    const old = await fakeOldInstance((origin) => listingFrom(origin, change(origin)));
    const next = await startSide("new", {}, { now: Date.now() });
    await expect(next.move.puller.start({ code: old.code, reauth }, null)).rejects.toMatchObject({
      code: "unreachable",
    });
    expect(getImport("imp1")).toBeNull();
  });

  it("reads and cancels only its own sets, whatever set ids the listing names", async () => {
    let offers: unknown[] = [];
    const old = await fakeOldInstance((origin) => {
      if (offers.length === 0) {
        offers = [{ part: 1, offer: offerFrom(origin, 1) }];
      }
      return listingFrom(origin, { offers });
    });
    const next = await startSide("new", {}, { now: Date.now() });
    // A set of this instance's that is nothing to do with the move: another consumer's, from another peer.
    const foreign = await next.shared.component.accept({
      fromPeerId: "someone-else",
      offer: offerFrom(old.origin, 1),
      purpose: { kind: "test", ref: "not-a-move" },
      destination: "elsewhere",
    });
    expect(foreign.ok).toBe(true);
    const { importId } = await next.move.puller.start({ code: old.code, reauth }, null);
    await next.move.puller.confirm(importId);
    await next.move.tick();
    // The listing's part 1 names that set: it is not the pull's, so part 1 has not started.
    expect(next.move.puller.status(importId)?.parts).toEqual([
      { partNumber: 1, bytesDone: 0, bytes: 10, state: "waiting" },
    ]);
    // Ending the pull cancels its own sets and leaves the other one alone.
    updateImportStatus(importId, "cancelled");
    await next.move.tick();
    expect(next.move.puller.status(importId)?.state).toBe("failed");
    expect(next.shared.component.status(setIdFor(1))?.state).not.toBe("cancelled");
    expect(next.shared.component.status(setIdFor(1))?.purpose).toEqual({ kind: "test", ref: "not-a-move" });
  });
});

describe("how long a claimed code serves", () => {
  it("stops serving, and says expired, once the move is older than its sending horizon", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one")]);
    const old = await startSide("old", { preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const decoded = decodeMoveCode(code, { allowLoopbackHttp: true });
    if (!decoded.ok) {
      throw new Error(decoded.error);
    }
    const secret = decoded.fields.secret; // secret-scan-ok: the test's own freshly issued code
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    const claim = getPull(importId)?.claim ?? "";
    next.move.stop();
    await until("the part's offer", async () => {
      await old.move.source.offerReady(EXPORT_ID);
      return (await listingOffers(old, secret, claim, clock)).length > 0;
    });
    const [offer] = await listingOffers(old, secret, claim, clock);
    const fileUrl = new URL("f/0", offer.manifestUrl).toString();
    expect((await signedFileGet(fileUrl, secret, claim, clock)).status).toBe(200);

    clock.now += MOVE_SENDING_HORIZON_MS;
    const purpose = moveTransferPurpose({ exportId: EXPORT_ID, part: 1 });
    expect(old.move.source.mayServe({ peerId: `code:${getMove(EXPORT_ID)?.keyId}`, purpose })).toBe(false);
    expect((await signedFileGet(fileUrl, secret, claim, clock)).status).toBe(403);
    const url = `${old.origin}${MOVE_LISTING_ROUTE_PREFIX}${EXPORT_ID}`;
    const listing = await fetch(url, {
      headers: signMoveRequest({
        key: moveSigningKey(secret),
        keyId: moveKeyId(secret),
        method: "GET",
        url,
        claim,
        now: clock.now,
      }),
    });
    expect(listing.status).toBe(410);
    expect(await listing.json()).toEqual({ error: "expired" });
    expect((await old.move.source.status(EXPORT_ID))?.state).toBe("expired");
  });

  it("forgets a refused pull's key once its sets are settled", async () => {
    const clock = { now: Date.now() };
    const { preparedSet } = await fakePreparedSet([Buffer.from("one"), Buffer.from("two")], { rolling: true });
    const old = await startSide("old", { preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    await next.move.puller.confirm(importId);
    await old.move.source.offerReady(EXPORT_ID);
    await next.move.tick();
    const setId = getPull(importId)?.listing?.offers[0]?.offer.setId;
    expect(setId).toMatch(/^[a-f0-9]{64}$/);
    await until("part 1 to be taken", () => next.shared.component.status(setId ?? "") !== null, next.move.tick);
    await old.move.source.revoke(EXPORT_ID, "operator");
    await until("the refusal", () => next.move.puller.status(importId)?.state === "refused", next.move.tick);
    await until(
      "the key to be forgotten",
      () => getPull(importId)?.signingKey === "" && getPull(importId)?.claim === "",
      next.move.tick,
    );
    expect(next.move.puller.status(importId)).toMatchObject({ state: "refused", refusal: "revoked" });
    // A forgotten key signs nothing more.
    await expect(
      next.move.puller.signedFetch(moveTargetSidePeerId(old.peerId), `${old.origin}/__files__/xfer_${setId}/manifest`, {
        method: "GET",
        signal: AbortSignal.timeout(1000),
        redirect: "error",
      }),
    ).rejects.toMatchObject({ reason: "unauthorized" });
  });
});

/** A claimed move whose parts are offered, with what a puller signs requests with. */
async function claimedMove(contents: Buffer[]) {
  const clock = { now: Date.now() };
  const prepared = await fakePreparedSet(contents);
  const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
  const next = await startSide("new", {}, clock);
  const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
  const decoded = decodeMoveCode(code, { allowLoopbackHttp: true });
  if (!decoded.ok) {
    throw new Error(decoded.error);
  }
  const secret = decoded.fields.secret; // secret-scan-ok: the test's own freshly issued code
  const { importId } = await next.move.puller.start({ code, reauth }, null);
  const claim = getPull(importId)?.claim ?? "";
  // Nothing is confirmed, so the new instance takes nothing: every request below is the test's own.
  next.move.stop();
  await until("every part's offer", async () => {
    await old.move.source.offerReady(EXPORT_ID);
    return (await listingOffers(old, secret, claim, clock)).length === contents.length;
  });
  const offers = await listingOffers(old, secret, claim, clock);
  const fileUrl = (n: number) => new URL("f/0", offers[n - 1].manifestUrl).toString();
  return { clock, prepared, old, secret, claim, fileUrl };
}

describe("what a claimed move still serves", () => {
  it("nothing once its backup is deleted, expired or failed: the code is revoked", async () => {
    const { clock, prepared, old, secret, claim, fileUrl } = await claimedMove([Buffer.from("one")]);
    expect((await signedFileGet(fileUrl(1), secret, claim, clock)).status).toBe(200);

    prepared.discard();
    await until("the code to be revoked", () => getMove(EXPORT_ID)?.revokedAt != null);
    expect((await old.move.source.status(EXPORT_ID))?.refusal).toBe("revoked");
    await until("serving to end", async () => (await signedFileGet(fileUrl(1), secret, claim, clock)).status === 403);
    expect(old.audit.map((entry) => entry.action)).toContain("move.revoke");
  });

  it("at most MOVE_MAX_OPEN_FILES of its files at once; a request past that is an interruption the puller retries", async () => {
    const { clock, old, secret, claim, fileUrl } = await claimedMove([Buffer.from("one"), Buffer.from("two")]);
    // Files of this move held open, as that many long ranges would hold them.
    const held: Array<{ handle: FileHandle }> = [];
    for (let n = 0; n < MOVE_MAX_OPEN_FILES; n++) {
      const opened = await old.move.source.openSource(moveSourceRef({ exportId: EXPORT_ID, part: 1 + (n % 2) }));
      if (!("handle" in opened)) {
        throw new Error("the part did not open");
      }
      held.push(opened);
    }
    await expect(old.move.source.openSource(moveSourceRef({ exportId: EXPORT_ID, part: 1 }))).rejects.toThrow();
    const busy = await signedFileGet(fileUrl(2), secret, claim, clock);
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: "interrupted" });

    // Nothing failed for good: once one closes, the same request is served.
    await held.pop()?.handle.close();
    const served = await signedFileGet(fileUrl(2), secret, claim, clock);
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).toString()).toBe("two");
    for (const opened of held.splice(0)) {
      await opened.handle.close();
    }
    // Every file closed is counted back: a full set of them opens again.
    for (let n = 0; n < MOVE_MAX_OPEN_FILES; n++) {
      const opened = await old.move.source.openSource(moveSourceRef({ exportId: EXPORT_ID, part: 1 }));
      if ("handle" in opened) {
        held.push(opened);
      }
    }
    expect(held).toHaveLength(MOVE_MAX_OPEN_FILES);
    for (const opened of held.splice(0)) {
      await opened.handle.close();
    }
  });
});

async function signedFileGet(url: string, secret: string, claim: string, clock: Clock): Promise<Response> {
  return await fetch(url, {
    headers: signMoveRequest({
      key: moveSigningKey(secret),
      keyId: moveKeyId(secret),
      method: "GET",
      url,
      claim,
      now: clock.now,
    }),
  });
}

describe("authority on the transfer route", () => {
  /** A signed request to the old instance's transfer route, as the new instance would make it. */
  async function signedGet(
    old: Side,
    url: string,
    p: { secret: string; claim: string; range?: string; now: number },
  ): Promise<Response> {
    return await fetch(url, {
      headers: {
        ...(p.range ? { range: p.range } : {}),
        ...signMoveRequest({
          key: moveSigningKey(p.secret),
          keyId: moveKeyId(p.secret),
          method: "GET",
          url,
          claim: p.claim,
          now: p.now,
        }),
      },
    });
  }

  it("serves a part only to the claimed code, and stops a resumed range the moment the code is revoked", async () => {
    const clock = { now: Date.now() };
    const bytes = Buffer.alloc(2 * 1024 * 1024, 3);
    const { preparedSet } = await fakePreparedSet([bytes]);
    const old = await startSide("old", { preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const decoded = decodeMoveCode(code, { allowLoopbackHttp: true });
    if (!decoded.ok) {
      throw new Error(decoded.error);
    }
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    // Confirmed while the listing it holds has no offers yet, so nothing is fetched on its own.
    await next.move.puller.confirm(importId);
    const pull = getPull(importId);
    if (!pull) {
      throw new Error("no pull row");
    }
    // Stop the new instance fetching on its own, so the requests below are the only ones.
    next.move.stop();
    await until("the part's offer", async () => {
      await old.move.source.offerReady(EXPORT_ID);
      return (await listingOffers(old, decoded.fields.secret, pull.claim, clock)).length > 0;
    });
    const [offer] = await listingOffers(old, decoded.fields.secret, pull.claim, clock);
    const fileUrl = new URL("f/0", offer.manifestUrl).toString();

    // The claimed code with its claim: a range, as a resumed download asks for it.
    const resumed = await signedGet(old, fileUrl, {
      secret: decoded.fields.secret, // secret-scan-ok: the test's own freshly issued code
      claim: pull.claim,
      range: `bytes=1024-${bytes.length - 1}`,
      now: clock.now,
    });
    expect(resumed.status).toBe(206);
    expect(Buffer.from(await resumed.arrayBuffer()).equals(bytes.subarray(1024))).toBe(true);

    // The same code with another claim token: a second holder of the code is nobody here.
    const stranger = await signedGet(old, fileUrl, {
      secret: decoded.fields.secret, // secret-scan-ok: the test's own freshly issued code
      claim: newMoveToken(),
      now: clock.now,
    });
    expect(stranger.status).toBe(401);
    // A key nobody issued.
    const forged = await signedGet(old, fileUrl, { secret: newMoveToken(), claim: pull.claim, now: clock.now }); // secret-scan-ok: a random key nobody issued
    expect(forged.status).toBe(401);
    // Unsigned: not the move's at all, and the primary (A2A) refuses it.
    expect((await fetch(fileUrl)).status).toBe(401);

    await old.move.source.revoke(EXPORT_ID, "operator");
    const afterRevoke = await signedGet(old, fileUrl, {
      secret: decoded.fields.secret, // secret-scan-ok: the test's own freshly issued code
      claim: pull.claim,
      range: `bytes=2048-${bytes.length - 1}`,
      now: clock.now,
    });
    expect(afterRevoke.status).toBe(403);
    expect(await afterRevoke.json()).toEqual({ error: "revoked" });
    expect((await old.move.source.status(EXPORT_ID))?.state).toBe("revoked");
    expect(old.audit.map((entry) => entry.action)).toContain("move.revoke");

    // And the new instance, asking again, is told in the listing's words.
    await next.move.tick();
    expect(next.move.puller.status(importId)).toMatchObject({ state: "refused", refusal: "revoked" });
  });

  it("refuses the move by name when a part in a rolling window turns out too large", async () => {
    const clock = { now: Date.now() };
    const prepared = await fakePreparedSet([Buffer.from("part one"), Buffer.from("part two")], {
      rolling: true,
      oversizePart: 2,
    });
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", {}, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    const { importId } = await next.move.puller.start({ code, reauth }, null);
    await next.move.puller.confirm(importId);

    await until("the refusal", () => next.move.puller.status(importId)?.state === "refused", next.move.tick);
    expect(next.move.puller.status(importId)).toMatchObject({
      refusal: "part_too_large",
      refusalDetail: { partNumber: 2, bytes: LIMITS.fileBytes + 1 },
    });
    // The import failed with its pull, and forgot its passphrase.
    expect(getImport(importId)?.status).toBe("failed");
    await vi.waitFor(() => expect(forgotten).toContain(importId));
    expect(await old.move.source.status(EXPORT_ID)).toMatchObject({
      state: "failed",
      refusal: "part_too_large",
      refusalDetail: { partNumber: 2, bytes: LIMITS.fileBytes + 1 },
    });
  });
});

async function listingOffers(old: Side, secret: string, claim: string, clock: Clock) {
  const url = `${old.origin}${MOVE_LISTING_ROUTE_PREFIX}${EXPORT_ID}`;
  const response = await fetch(url, {
    headers: signMoveRequest({
      key: moveSigningKey(secret),
      keyId: moveKeyId(secret),
      method: "GET",
      url,
      claim,
      now: clock.now,
    }),
  });
  const body = (await response.json()) as { offers?: Array<{ offer: { manifestUrl: string } }> };
  return (body.offers ?? []).map((entry) => entry.offer);
}

describe("the production seams", () => {
  afterEach(() => {
    configureBackupMoveDeps(null);
  });

  it("prepare lane 1's full backup, keep its refusal codes, and read lane 2's fresh check", async () => {
    configureBackupMoveDeps(null);
    const deps = backupMoveDeps();
    const { BackupStartError } = await import("../full-backup.js");
    bound.startFullBackup.mockResolvedValueOnce({ exportId: "exp-full", mode: "wholeSet" });
    await expect(
      deps.preparedSet.prepareFullBackup({
        actor: "operator-1",
        includeSecrets: true, // secret-scan-ok: a boolean flag name
        passphrase: "a long enough passphrase", // secret-scan-ok: a test passphrase
        reauth: { password: "checked already" }, // secret-scan-ok: a test password
      }),
    ).resolves.toEqual({ exportId: "exp-full" });
    expect(bound.startFullBackup).toHaveBeenCalledWith({
      actor: "operator-1",
      includeSecrets: true, // secret-scan-ok: a boolean flag name
      passphrase: "a long enough passphrase", // secret-scan-ok: a test passphrase
    });
    bound.startFullBackup.mockRejectedValueOnce(new BackupStartError("passphrase_required", "Choose a passphrase."));
    const refused = deps.preparedSet.prepareFullBackup({
      actor: "operator-1",
      includeSecrets: true, // secret-scan-ok: a boolean flag name
      reauth: { password: "checked already" }, // secret-scan-ok: a test password
    });
    await expect(refused).rejects.toBeInstanceOf(MoveSourceError);
    await expect(refused).rejects.toMatchObject({ code: "passphrase_required" });
    await expect(deps.freshCheck()).resolves.toMatchObject({ fresh: true });
    expect(bound.checkFresh).toHaveBeenCalledOnce();
  });
});

describe("what a move carries", () => {
  it("Move by code carries the parent", async () => {
    // A real backup of Northwind Holding > Europe, moved by code and restored on the
    // other side: the parent rides the same manifest as any import.
    const root = await tempDir("move-parents-");
    const previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
    process.env.WORKSPACE_BASE_PATH = path.join(root, "workspace-base");
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    cleanups.push(() => {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      if (previousWorkspaceBase === undefined) {
        delete process.env.WORKSPACE_BASE_PATH;
      } else {
        process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
      }
    });
    const withWorkspace = (name: string, workspaceId: string, parentId?: string) => {
      const project = createProject({ name, ...(parentId ? { parentId } : {}) });
      const localPath = path.join(root, "workspaces", workspaceId);
      fs.mkdirSync(localPath, { recursive: true });
      const now = new Date().toISOString();
      getOrchestrationDb()
        .prepare(
          `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
           VALUES (?, ?, ?, NULL, ?, 0, NULL, 'workspace', ?, ?)`,
        )
        .run(...sqlParams(workspaceId, workspaceId, workspaceId, localPath, now, now));
      setProjectLink({ projectId: project.id, entityType: "workspace", entityId: workspaceId, access: "use" });
      return project.id;
    };
    const g1 = withWorkspace("Northwind Holding", "g1-files");
    const europe = withWorkspace("Europe", "europe-files", g1);
    const exported = await new Promise<{ id: string }>((resolve, reject) => {
      startExport({
        selection: { workspaces: ["g1-files", "europe-files"] },
        scope: { kind: "allProjects" },
        flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
        actor: "operator",
        platformVersion: "test",
        onComplete: (record) => (record.status === "ready" ? resolve(record) : reject(new Error(record.error ?? ""))),
      });
    });
    const exportDir = path.join(orchestrationDataDir(), "backups", "exports", exported.id);
    const partFiles = fs
      .readdirSync(exportDir)
      .filter((name) => name.startsWith("export-") && name.endsWith(".zip"))
      .toSorted();
    const contents = partFiles.map((name) => fs.readFileSync(path.join(exportDir, name)));

    const clock = { now: Date.now() };
    const prepared = await fakePreparedSet(contents);
    const target = await fakeStaging();
    const old = await startSide("old", { preparedSet: prepared.preparedSet }, clock);
    const next = await startSide("new", { staging: target.staging }, clock);
    const { code } = await old.move.source.issue({ exportId: EXPORT_ID, reauth }, null);
    await next.move.puller.start({ code, reauth }, null);
    await next.move.puller.confirm("imp1");
    await until("the pull to finish", () => next.move.puller.status("imp1")?.state === "pulled", next.move.tick);

    // The new instance: the projects are gone, and the moved parts restore them.
    deleteProject(europe);
    deleteProject(g1);
    const restore = createImportRecord("operator");
    for (const [index] of contents.entries()) {
      const name = formatPartFileName(EXPORT_ID, index + 1, false);
      const destination = path.join(importStagingDir(restore.id), name);
      fs.copyFileSync(path.join(target.dir, "imp1", name), destination);
      await onPartUploaded(restore.id, destination, name);
    }
    await previewImport(restore.id);
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(restore.id, resolution);
    await applyImport(restore.id, { ...resolution, expectedPlan: plan! });

    expect(getProject(g1)?.parentId).toBeNull();
    expect(getProject(europe)?.parentId).toBe(g1);
  });
});
