/**
 * The upload route's backup-import target (a part of a backup, uploaded into
 * a restore). A part can carry every secret of an instance and a restore
 * replaces its stores, so every step needs the shared runtime token or a
 * paired device holding `operator.admin`, in the Authorization header. A
 * session record on disk never names a path: a backup part's bytes are always
 * at its import's `.incoming/<uploadId>.part`. A cancelled restore's uploads
 * give back their space and take no more bytes.
 */
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createImportRecord, discardImportStaging, touchUploadSpace } from "../../backup/import-staging.js";
import { getImport, updateImportStatus } from "../../backup/registry.js";
import {
  closeOrchestrationDb,
  orchestrationDataDir,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { jobsHttpHandler } from "./handler.js";

const RUNTIME_TOKEN = "runtime-shared-token-for-backup-tests"; // secret-scan-ok: test fixture
const ADMIN = { id: "device-admin", token: "device-admin-token-0123456789" }; // secret-scan-ok: test fixture
const WRITER = { id: "device-writer", token: "device-writer-token-0123456789" }; // secret-scan-ok: test fixture

let stateDir = "";
const previous: Record<string, string | undefined> = {};

function pairedDevice(id: string, token: string, scopes: string[]) {
  return {
    deviceId: id,
    publicKey: `${id}-key`,
    role: "operator",
    roles: ["operator"],
    scopes,
    tokens: { operator: { token, role: "operator", scopes, createdAtMs: 1 } },
    createdAtMs: 1,
    approvedAtMs: 1,
  };
}

/** The link the browser signs for a file it shows. */
function signedFileQuery(device: { id: string; token: string }): string {
  const expires = Math.floor(Date.now() / 1000) + 60 * 60;
  const sig = createHmac("sha256", device.token).update(`${expires}::`).digest("hex");
  return new URLSearchParams({ expires: String(expires), deviceId: device.id, sig }).toString();
}

type Recorded = { status: number; body: Record<string, unknown> };

async function call(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: Record<string, unknown> | Buffer,
): Promise<Recorded> {
  const encoded = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const req = Readable.from(encoded ? [encoded] : []) as unknown as Record<string, unknown>;
  req.method = method;
  req.url = url;
  req.headers = { ...headers, ...(encoded ? { "content-length": String(encoded.length) } : {}) };
  req.socket = { remoteAddress: "127.0.0.1" };
  const recorded: Recorded = { status: 0, body: {} };
  const res = {
    headersSent: false,
    setHeader() {},
    writeHead(status: number) {
      recorded.status = status;
      return res;
    },
    end(chunk?: string | Buffer) {
      recorded.body =
        chunk === undefined || String(chunk) === "" ? {} : (JSON.parse(String(chunk)) as Record<string, unknown>);
      return res;
    },
  };
  await jobsHttpHandler(req as never, res as never);
  return recorded;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const START = "/__jobs__/workspace-upload/start";

async function startPart(importId: string, headers: Record<string, string>): Promise<Recorded> {
  return await call("POST", START, headers, {
    totalBytes: 10,
    target: { type: "backup-import", importId, filename: "export-abc-part-001.zip" },
  });
}

/** The folder upload sessions are recorded in (the handler's UPLOAD_TMP_DIR). */
function sessionsDir(): string {
  return path.join(resolveManagedPlayerOneTmpDir(), "workspace-uploads");
}

beforeAll(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-backup-upload-")));
  fs.mkdirSync(path.join(stateDir, "devices"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "devices", "paired.json"),
    JSON.stringify({
      [ADMIN.id]: pairedDevice(ADMIN.id, ADMIN.token, ["operator.admin", "operator.read", "operator.write"]),
      [WRITER.id]: pairedDevice(WRITER.id, WRITER.token, ["operator.read", "operator.write"]),
    }),
  );
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_GATEWAY_TOKEN", "CLAWDBOT_GATEWAY_TOKEN"]) {
    previous[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture
  delete process.env.CLAWDBOT_GATEWAY_TOKEN;
  setOrchestrationDbPathForTests(path.join(stateDir, "jobs", "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe("a backup part's upload", () => {
  it("needs operator.admin on the device token, in the Authorization header", async () => {
    const importId = createImportRecord("operator").id;
    expect((await startPart(importId, bearer(WRITER.token))).status).toBe(403);
    expect((await call("POST", `${START}?${signedFileQuery(ADMIN)}`, {}, {})).status).toBe(401);
    const byRuntime = await startPart(importId, bearer(RUNTIME_TOKEN));
    expect(byRuntime.status).toBe(200);

    const started = await startPart(importId, bearer(ADMIN.token));
    expect(started.status).toBe(200);
    const uploadId = started.body.uploadId as string;
    const steps: Array<[string, string, Record<string, unknown> | Buffer | undefined]> = [
      ["GET", `/__jobs__/workspace-upload/status?uploadId=${uploadId}`, undefined],
      ["PUT", `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`, Buffer.alloc(10, 1)],
      ["POST", "/__jobs__/workspace-upload/complete", { uploadId }],
      ["POST", "/__jobs__/workspace-upload/cancel", { uploadId }],
    ];
    for (const [method, url, body] of steps) {
      expect((await call(method, url, bearer(WRITER.token), body)).status, url).toBe(403);
    }
    expect(
      (await call("GET", `/__jobs__/workspace-upload/status?uploadId=${uploadId}`, bearer(ADMIN.token))).body,
    ).toMatchObject({
      uploadId,
      receivedBytes: 0,
      totalBytes: 10,
    });
    for (const id of [uploadId, byRuntime.body.uploadId as string]) {
      expect(
        (await call("POST", "/__jobs__/workspace-upload/cancel", bearer(ADMIN.token), { uploadId: id })).status,
      ).toBe(200);
    }
  });

  it("never takes a path from a session record on disk", async () => {
    const importId = createImportRecord("operator").id;
    const victim = path.join(stateDir, "victim.txt");
    fs.writeFileSync(victim, "keep");
    fs.mkdirSync(sessionsDir(), { recursive: true });
    const now = new Date().toISOString();
    const record = (uploadId: string, fields: Record<string, unknown>) =>
      fs.writeFileSync(
        path.join(sessionsDir(), `${uploadId}.json`),
        JSON.stringify({
          uploadId,
          workspaceId: "",
          path: "export-abc-part-001.zip",
          totalBytes: 10,
          overwrite: true,
          receivedBytes: 0,
          createdAt: now,
          updatedAt: now,
          kind: "backup-import",
          dataPath: victim,
          ...fields,
        }),
      );
    // One the sweep removes (no date), one with an import id that is a path, one that looks right.
    const stale = randomUUID();
    const traversal = randomUUID();
    const plausible = randomUUID();
    record(stale, { importId, updatedAt: "not a date" });
    record(traversal, { importId: "../../../elsewhere" });
    record(plausible, { importId });

    const status = await call("GET", `/__jobs__/workspace-upload/status?uploadId=${plausible}`, bearer(ADMIN.token));
    expect(status.status).toBe(200);
    expect(
      (await call("POST", "/__jobs__/workspace-upload/cancel", bearer(ADMIN.token), { uploadId: plausible })).status,
    ).toBe(200);
    expect(
      (await call("POST", "/__jobs__/workspace-upload/cancel", bearer(ADMIN.token), { uploadId: traversal })).status,
    ).toBe(200);

    expect(fs.readFileSync(victim, "utf-8")).toBe("keep");
    for (const uploadId of [stale, traversal, plausible]) {
      expect(fs.existsSync(path.join(sessionsDir(), `${uploadId}.json`)), uploadId).toBe(false);
    }
  });

  it("gives back its space when the restore is cancelled, and then takes no more bytes", async () => {
    const importId = createImportRecord("operator").id;
    const started = await startPart(importId, bearer(ADMIN.token));
    expect(started.status).toBe(200);
    const uploadId = started.body.uploadId as string;
    expect(touchUploadSpace(uploadId)).toBe(true);

    // What backup.import.cancel does.
    updateImportStatus(importId, "cancelled");
    discardImportStaging(importId);
    expect(touchUploadSpace(uploadId)).toBe(false);

    // The next upload call sweeps the cancelled restore's session away.
    const chunk = await call(
      "PUT",
      `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`,
      bearer(ADMIN.token),
      Buffer.alloc(10, 1),
    );
    expect(chunk.status).toBe(404);
    expect(fs.existsSync(path.join(sessionsDir(), `${uploadId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(orchestrationDataDir(), "backups", "imports", importId))).toBe(false);
    expect(getImport(importId)?.status).toBe("cancelled");
  });
});
