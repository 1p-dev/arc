import { Readable } from "node:stream";
import * as nodeFs from "node:fs/promises";
import * as nodePath from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  managedRoot: `${process.env.TEMP ?? process.env.TMP ?? process.cwd()}/player-one-workspace-upload-http-${process.pid}`,
  workspacePath: "",
  committedBytes: Buffer.alloc(0),
}));

const mocks = vi.hoisted(() => ({
  workspaceGet: vi.fn(),
  writeWorkspaceFileFromLocalPath: vi.fn(),
}));

// Backup parts are admitted by free space. A case that must not depend on this
// machine's disk says what the admission answers; the rest ask the real one.
const admission = vi.hoisted(() => ({ answer: null as null | "admit" }));
vi.mock("../../runtime/src/infra/storage-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/infra/storage-admission.js")>();
  return {
    ...actual,
    reserveStorage: async (params: Parameters<typeof actual.reserveStorage>[0]) =>
      admission.answer === "admit"
        ? { ok: true as const, reservation: { release: () => undefined, revalidate: async () => ({ ok: true as const }) } }
        : actual.reserveStorage(params),
  };
});

vi.mock("../../runtime/src/infra/managed-temp.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveManagedPlayerOneTmpDir: () => state.managedRoot,
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: mocks.workspaceGet,
}));

vi.mock("../../runtime/src/workspaces/files.js", () => ({
  writeWorkspaceFileFromLocalPath: mocks.writeWorkspaceFileFromLocalPath,
}));

// One canon mock where two seam mocks used to sit (the second silently
// replaced the first, so the old getStateDir double was dead; the moved
// handler's alias now genuinely resolves the managed root).
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => state.managedRoot,
  resolvePlayerOneConfigPath: () => nodePath.join(state.managedRoot, "1p.json"),
  playerOneStatePath: (...parts: string[]) => nodePath.join(state.managedRoot, ...parts),
}));

// The seam double split into the four runtime modules the moved handler
// imports directly (chunk 23).
vi.mock("../../runtime/src/voice/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  endVoiceSession: vi.fn(),
  getVoiceSession: vi.fn(),
  recordVoiceCallEnded: vi.fn(),
  primeVoiceCall: vi.fn(),
  startVoiceSession: vi.fn(),
}));
vi.mock("../../runtime/src/voice/credentials.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listVoiceCredentials: vi.fn(),
  removeVoiceCredential: vi.fn(),
  resolveVoiceCredentials: vi.fn(),
}));
vi.mock("../../runtime/src/voice/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  hasVoiceBotUrl: vi.fn(() => false),
}));
vi.mock("../../runtime/src/voice/setup-tool.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  linkVoiceCredentialRef: vi.fn(),
}));

vi.mock("../../runtime/src/workspaces/pptx-preview.js", () => ({
  isPowerPointPath: vi.fn(),
  renderPowerPointPreviewPdf: vi.fn(),
}));

vi.mock("../../runtime/src/vault/secret-transport.js", () => ({
  ttlForAgent: vi.fn(),
  vaultInvalidate: vi.fn(),
  vaultStore: vi.fn(),
}));

vi.mock("../../runtime/src/vault/user-prompt-vault.js", () => ({
  InvalidCredentialNameError: class InvalidCredentialNameError extends Error {},
  saveAgentImportedVaultCredential: vi.fn(),
  saveUserPromptVaultCredential: vi.fn(),
}));

vi.mock("../../runtime/src/agents/tools/oc-vault-manage-tool.js", () => ({
  createOcVaultManageTool: vi.fn(),
}));

vi.mock("../../runtime/src/vault/access.js", () => ({
  resolveDefaultAgentId: vi.fn(),
}));

vi.mock("../../runtime/src/platform/site-settings.js", () => ({
  readSiteSettings: vi.fn(),
}));

vi.mock("../../runtime/src/branding/materialise.js", () => ({
  readBrandingIndex: vi.fn(),
}));

vi.mock("../../runtime/src/workspaces/file-cache.js", () => ({
  buildWorkspaceFileEtag: vi.fn(),
  WORKSPACE_FILE_CACHE_CONTROL: "no-store",
}));

vi.mock("../../runtime/src/infra/device-bootstrap.js", () => ({
  issueDeviceBootstrapToken: vi.fn(),
}));

vi.mock("../../runtime/src/vault/runtime.js", () => ({
  getVaultService: vi.fn(),
}));

vi.mock("../../runtime/src/vault/capture.js", () => ({
  VAULT_CAPTURE_MAX_BYTES: 1024,
  vaultAgentImportStore: vi.fn(),
  vaultCaptureStore: vi.fn(),
}));

vi.mock("../../runtime/src/vault/cors.js", () => ({
  vaultCorsHeaders: vi.fn(),
  vaultRequestOrigin: vi.fn(),
}));

vi.mock("../../runtime/src/vault/import-http.js", () => ({
  isDirectLoopbackVaultImport: vi.fn(),
}));

import { jobsHttpHandler } from "../../runtime/src/gateway/player-one-http/handler.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { createImportRecord, importStagingDir } from "../../runtime/src/backup/import-staging.js";
import { getImport } from "../../runtime/src/backup/registry.js";
import { ZipPartWriter } from "../../runtime/src/backup/zip-stream.js";

const TOKEN = "workspace-upload-test-token"; // secret-scan-ok: test fixture
const FILE_PATH = "uploads/voice-note.webm";
const MODIFIED_AT = "2026-08-01T12:00:00.000Z";

class CaptureResponse {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  // `Buffer.alloc` is Buffer<ArrayBuffer>; the parameter of `end` is a plain
  // Buffer (ArrayBufferLike), so the field has to be the wider one.
  body: Buffer = Buffer.alloc(0);

  writeHead(statusCode: number, headers?: Record<string, unknown>) {
    this.statusCode = statusCode;
    this.headers = headers ?? {};
    return this;
  }

  end(body?: string | Buffer) {
    this.body = body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(body);
    return this;
  }

  json<T>(): T {
    return JSON.parse(this.body.toString("utf8")) as T;
  }
}

function request(method: string, url: string, body?: Buffer): IncomingMessage {
  const req = Readable.from(body ? [body] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    authorization: `Bearer ${TOKEN}`,
    ...(body ? { "content-length": String(body.length) } : {}),
  };
  return req;
}

async function call(
  method: string,
  url: string,
  body?: Buffer | Record<string, unknown>,
): Promise<CaptureResponse> {
  const encoded = Buffer.isBuffer(body)
    ? body
    : body === undefined
      ? undefined
      : Buffer.from(JSON.stringify(body));
  const response = new CaptureResponse();
  await expect(
    jobsHttpHandler(
      request(method, url, encoded),
      response as unknown as ServerResponse,
    ),
  ).resolves.toBe(true);
  return response;
}

function uploadDirectory(): string {
  return nodePath.join(state.managedRoot, "workspace-uploads");
}

function uploadMetaPath(uploadId: string): string {
  return nodePath.join(uploadDirectory(), `${uploadId}.json`);
}

function uploadDataPath(uploadId: string): string {
  return nodePath.join(uploadDirectory(), `${uploadId}.part`);
}

async function startUpload(totalBytes: number): Promise<string> {
  const response = await call("POST", "/__jobs__/workspace-upload/start", {
    workspaceId: "workspace-test",
    path: FILE_PATH,
    totalBytes,
    overwrite: false,
  });
  expect(response.statusCode).toBe(200);
  const payload = response.json<{
    uploadId: string;
    receivedBytes: number;
    totalBytes: number;
  }>();
  expect(payload).toMatchObject({ receivedBytes: 0, totalBytes });
  return payload.uploadId;
}

beforeEach(async () => {
  await nodeFs.rm(state.managedRoot, { recursive: true, force: true });
  state.workspacePath = nodePath.join(state.managedRoot, "workspace");
  state.committedBytes = Buffer.alloc(0);
  await nodeFs.mkdir(state.workspacePath, { recursive: true });
  vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", TOKEN);
  vi.clearAllMocks();
  mocks.workspaceGet.mockResolvedValue({
    id: "workspace-test",
    localPath: state.workspacePath,
  });
  mocks.writeWorkspaceFileFromLocalPath.mockImplementation(
    async (_ref: unknown, relativePath: string, sourcePath: string) => {
      state.committedBytes = await nodeFs.readFile(sourcePath);
      return {
        root: state.workspacePath,
        path: relativePath,
        fileName: nodePath.basename(relativePath),
        size: state.committedBytes.length,
        modifiedAt: MODIFIED_AT,
      };
    },
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await nodeFs.rm(state.managedRoot, { recursive: true, force: true });
});

describe("workspace upload HTTP completion receipts", () => {
  it("retains a durable receipt and makes completion idempotent", async () => {
    const bytes = Buffer.from("durable voice note");
    const uploadId = await startUpload(bytes.length);

    const activeStatus = await call(
      "GET",
      `/__jobs__/workspace-upload/status?uploadId=${uploadId}`,
    );
    expect(activeStatus.statusCode).toBe(200);
    expect(activeStatus.json()).toEqual({
      uploadId,
      receivedBytes: 0,
      totalBytes: bytes.length,
      completed: false,
    });

    const chunk = await call(
      "PUT",
      `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`,
      bytes,
    );
    expect(chunk.statusCode).toBe(200);
    expect(chunk.json()).toMatchObject({
      uploadId,
      receivedBytes: bytes.length,
      totalBytes: bytes.length,
      done: true,
    });

    const firstComplete = await call("POST", "/__jobs__/workspace-upload/complete", {
      uploadId,
    });
    const expectedResult = {
      root: state.workspacePath,
      path: FILE_PATH,
      fileName: "voice-note.webm",
      size: bytes.length,
      modifiedAt: MODIFIED_AT,
    };
    expect(firstComplete.statusCode).toBe(200);
    expect(firstComplete.json()).toEqual(expectedResult);
    expect(state.committedBytes).toEqual(bytes);
    expect(mocks.writeWorkspaceFileFromLocalPath).toHaveBeenCalledTimes(1);

    await expect(nodeFs.stat(uploadDataPath(uploadId))).rejects.toMatchObject({ code: "ENOENT" });
    const meta = JSON.parse(await nodeFs.readFile(uploadMetaPath(uploadId), "utf8")) as {
      updatedAt: string;
      completed?: { completedAt: string; result: typeof expectedResult };
    };
    expect(meta.completed).toEqual({
      completedAt: expect.any(String),
      result: expectedResult,
    });
    expect(meta.updatedAt).toBe(meta.completed?.completedAt);

    const completedStatus = await call(
      "GET",
      `/__jobs__/workspace-upload/status?uploadId=${uploadId}`,
    );
    expect(completedStatus.statusCode).toBe(200);
    expect(completedStatus.json()).toEqual({
      uploadId,
      receivedBytes: bytes.length,
      totalBytes: bytes.length,
      completed: true,
      size: bytes.length,
    });

    await nodeFs.writeFile(uploadDataPath(uploadId), bytes);
    mocks.workspaceGet.mockResolvedValue(null);
    const repeatedComplete = await call("POST", "/__jobs__/workspace-upload/complete", {
      uploadId,
    });
    expect(repeatedComplete.statusCode).toBe(200);
    expect(repeatedComplete.json()).toEqual(expectedResult);
    expect(mocks.writeWorkspaceFileFromLocalPath).toHaveBeenCalledTimes(1);
    await expect(nodeFs.stat(uploadDataPath(uploadId))).rejects.toMatchObject({ code: "ENOENT" });

    const lateChunk = await call(
      "PUT",
      `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=${bytes.length}`,
      Buffer.from("late"),
    );
    expect(lateChunk.statusCode).toBe(409);
    expect(lateChunk.json()).toEqual({
      error: "upload_completed",
      message: "Upload is already complete",
      receivedBytes: bytes.length,
      totalBytes: bytes.length,
      completed: true,
      size: bytes.length,
    });

    const staleMeta = {
      ...JSON.parse(await nodeFs.readFile(uploadMetaPath(uploadId), "utf8")),
      updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    };
    await nodeFs.writeFile(uploadMetaPath(uploadId), JSON.stringify(staleMeta), "utf8");
    const expiredStatus = await call(
      "GET",
      `/__jobs__/workspace-upload/status?uploadId=${uploadId}`,
    );
    expect(expiredStatus.statusCode).toBe(404);
    await expect(nodeFs.stat(uploadMetaPath(uploadId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cancellation removes both active session files", async () => {
    const uploadId = await startUpload(10);
    const chunk = await call(
      "PUT",
      `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`,
      Buffer.from("part"),
    );
    expect(chunk.statusCode).toBe(200);
    await expect(nodeFs.stat(uploadMetaPath(uploadId))).resolves.toBeDefined();
    await expect(nodeFs.stat(uploadDataPath(uploadId))).resolves.toBeDefined();

    const cancelled = await call("POST", "/__jobs__/workspace-upload/cancel", { uploadId });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ cancelled: true });
    await expect(nodeFs.stat(uploadMetaPath(uploadId))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(nodeFs.stat(uploadDataPath(uploadId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("truncates unacknowledged tail bytes before status, append, and completion", async () => {
    const expected = Buffer.from("abcdefghij");
    const uploadId = await startUpload(expected.length);

    const firstChunk = await call(
      "PUT",
      `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`,
      expected.subarray(0, 4),
    );
    expect(firstChunk.statusCode).toBe(200);

    await nodeFs.appendFile(uploadDataPath(uploadId), Buffer.from("stale-tail"));
    const secondChunk = await call(
      "PUT",
      `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=4`,
      expected.subarray(4),
    );
    expect(secondChunk.statusCode).toBe(200);
    expect(await nodeFs.readFile(uploadDataPath(uploadId))).toEqual(expected);

    await nodeFs.appendFile(uploadDataPath(uploadId), Buffer.from("status-tail"));
    const status = await call(
      "GET",
      `/__jobs__/workspace-upload/status?uploadId=${uploadId}`,
    );
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ receivedBytes: expected.length, completed: false });
    expect(await nodeFs.readFile(uploadDataPath(uploadId))).toEqual(expected);

    await nodeFs.appendFile(uploadDataPath(uploadId), Buffer.from("complete-tail"));
    const completed = await call("POST", "/__jobs__/workspace-upload/complete", { uploadId });
    expect(completed.statusCode).toBe(200);
    expect(state.committedBytes).toEqual(expected);
  });

  it("rejects traversal upload IDs before status or cancellation can derive a path", async () => {
    const sentinelMeta = nodePath.join(state.managedRoot, "sentinel.json");
    const sentinelPart = nodePath.join(state.managedRoot, "sentinel.part");
    const sentinelPayload = JSON.stringify({
      uploadId: "../sentinel",
      receivedBytes: 0,
      totalBytes: 0,
      updatedAt: new Date().toISOString(),
    });
    await nodeFs.writeFile(sentinelMeta, sentinelPayload, "utf8");
    await nodeFs.writeFile(sentinelPart, "keep", "utf8");

    const status = await call(
      "GET",
      "/__jobs__/workspace-upload/status?uploadId=..%2Fsentinel",
    );
    expect(status.statusCode).toBe(400);
    expect(status.json()).toEqual({ error: "invalid_request", message: "Invalid uploadId" });

    const cancelled = await call("POST", "/__jobs__/workspace-upload/cancel", {
      uploadId: "../sentinel",
    });
    expect(cancelled.statusCode).toBe(400);
    expect(cancelled.json()).toEqual({ error: "invalid_request", message: "Invalid uploadId" });
    expect(await nodeFs.readFile(sentinelMeta, "utf8")).toBe(sentinelPayload);
    expect(await nodeFs.readFile(sentinelPart, "utf8")).toBe("keep");
  });
});

describe("backup-import uploads", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(nodePath.join(state.managedRoot, "data", "orchestration.db"));
    admission.answer = null;
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    admission.answer = null;
  });

  /** One real part of a one-part backup: part.json first, the manifest last. */
  async function onePartBackup(exportId: string): Promise<Buffer> {
    const outDir = nodePath.join(state.managedRoot, `src-${exportId}`);
    await nodeFs.mkdir(outDir, { recursive: true });
    const writer = new ZipPartWriter({ outDir, exportId, compressionLevel: 0 });
    await writer.append("skills/a/SKILL.md", "# a\n");
    await writer.append(
      "manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        exportId,
        partNumber: 1,
        partCount: 1,
        platformVersion: "test",
        createdAt: MODIFIED_AT,
        createdBy: {},
        selection: {},
        flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
        entities: [],
        parts: [],
      }),
    );
    const [part] = await writer.close();
    return await nodeFs.readFile(part.path);
  }

  async function startPart(importId: string, filename: string, totalBytes: number): Promise<CaptureResponse> {
    return await call("POST", "/__jobs__/workspace-upload/start", {
      totalBytes,
      target: { type: "backup-import", importId, filename },
    });
  }

  it("writes the chunks straight into staging and counts the part in by its part.json, whatever its name", async () => {
    const importId = createImportRecord("operator").id;
    const bytes = await onePartBackup("uploadexp1");
    const start = await startPart(importId, "My backup (3).zip", bytes.length);
    expect(start.statusCode).toBe(200);
    const { uploadId } = start.json<{ uploadId: string }>();

    // No temporary copy: the bytes go to the import's own staging directory.
    const incoming = nodePath.join(importStagingDir(importId), ".incoming", `${uploadId}.part`);
    await expect(nodeFs.stat(incoming)).resolves.toBeDefined();
    await expect(nodeFs.stat(uploadDataPath(uploadId))).rejects.toMatchObject({ code: "ENOENT" });

    const chunk = await call("PUT", `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`, bytes);
    expect(chunk.statusCode).toBe(200);
    expect(await nodeFs.readFile(incoming)).toEqual(bytes);

    const complete = await call("POST", "/__jobs__/workspace-upload/complete", { uploadId });
    expect(complete.statusCode).toBe(200);
    expect(complete.json()).toMatchObject({
      ok: true,
      kind: "part",
      partNumber: 1,
      filename: "export-uploadexp1-part-001.zip",
      complete: true,
    });
    expect(await nodeFs.readFile(nodePath.join(importStagingDir(importId), "export-uploadexp1-part-001.zip"))).toEqual(
      bytes,
    );
    await expect(nodeFs.stat(incoming)).rejects.toMatchObject({ code: "ENOENT" });
    expect(getImport(importId)).toMatchObject({ status: "staged", exportId: "uploadexp1", partCount: 1 });
  });

  it("admits a part larger than the old 1 GB cap when the staging area has room", async () => {
    admission.answer = "admit";
    const importId = createImportRecord("operator").id;
    const start = await startPart(importId, "export-big-part-001.zip", 2_000_000_000);
    expect(start.statusCode).toBe(200);
    const { uploadId } = start.json<{ uploadId: string }>();
    const cancelled = await call("POST", "/__jobs__/workspace-upload/cancel", { uploadId });
    expect(cancelled.statusCode).toBe(200);
    await expect(
      nodeFs.stat(nodePath.join(importStagingDir(importId), ".incoming", `${uploadId}.part`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a part the staging area cannot hold, with 507 and the numbers", async () => {
    const importId = createImportRecord("operator").id;
    const start = await startPart(importId, "export-huge-part-001.zip", 10 ** 15);
    expect(start.statusCode).toBe(507);
    expect(start.json()).toMatchObject({ error: "insufficient_storage", neededBytes: 10 ** 15 });
  });

  it("refuses a part from another backup once the first has fixed the export", async () => {
    const importId = createImportRecord("operator").id;
    for (const [exportId, status] of [
      ["firstexp", 200],
      ["otherexp", 409],
    ] as const) {
      const bytes = await onePartBackup(exportId);
      const { uploadId } = (await startPart(importId, "part.zip", bytes.length)).json<{ uploadId: string }>();
      await call("PUT", `/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=0`, bytes);
      const complete = await call("POST", "/__jobs__/workspace-upload/complete", { uploadId });
      expect(complete.statusCode).toBe(status);
      if (status === 409) {
        expect(complete.json()).toMatchObject({ error: "foreign_part" });
      }
    }
  });

  it("refuses a name that is a path", async () => {
    const importId = createImportRecord("operator").id;
    const start = await startPart(importId, "../escape.zip", 10);
    expect(start.statusCode).toBe(400);
  });
});
