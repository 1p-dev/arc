import { Readable } from "node:stream";
import * as nodePath from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { beforeEach, describe, expect, it, vi } from "vitest";

// #316: a captured secret was given a 24-hour item TTL unless the prompt asked to
// persist it. The value is discoverable through vault search either way, so agents
// found and used it, and a day later it expired mid-session -- search hid it, exec
// refused it, and the user was never told their saved password was temporary.
// This drives the real capture route and asserts no expiry ever reaches the vault.

const state = vi.hoisted(() => ({
  managedRoot: `${process.env.TEMP ?? process.env.TMP ?? process.cwd()}/player-one-vault-capture-${process.pid}`,
}));

const mocks = vi.hoisted(() => ({
  saveUserPromptVaultCredential: vi.fn(),
  saveAgentImportedVaultCredential: vi.fn(),
  vaultCaptureStoreConsume: vi.fn(),
  vaultAgentImportStoreConsume: vi.fn(),
  isDirectLoopbackVaultImport: vi.fn(),
  vaultRequestOrigin: vi.fn(),
  vaultCorsHeaders: vi.fn(),
  getVaultService: vi.fn(),
}));

vi.mock("../../runtime/src/infra/managed-temp.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveManagedPlayerOneTmpDir: () => state.managedRoot,
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: vi.fn(),
}));

vi.mock("../../runtime/src/workspaces/files.js", () => ({
  writeWorkspaceFileFromLocalPath: vi.fn(),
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
vi.mock("../../runtime/src/voice/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  hasVoiceBotUrl: vi.fn(() => false),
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

vi.mock("../../runtime/src/vault/user-prompt-vault.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveAgentImportedVaultCredential: mocks.saveAgentImportedVaultCredential,
  saveUserPromptVaultCredential: mocks.saveUserPromptVaultCredential,
}));

vi.mock("../../runtime/src/agents/tools/oc-vault-manage-tool.js", () => ({
  createOcVaultManageTool: vi.fn(),
}));

vi.mock("../../runtime/src/vault/access.js", () => ({
  resolveDefaultAgentId: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/site-settings.js", () => ({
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
  getVaultService: mocks.getVaultService,
}));

vi.mock("../../runtime/src/vault/capture.js", () => ({
  VAULT_CAPTURE_MAX_BYTES: 1024,
  vaultAgentImportStore: { consume: mocks.vaultAgentImportStoreConsume },
  vaultCaptureStore: { consume: mocks.vaultCaptureStoreConsume },
}));

vi.mock("../../runtime/src/vault/cors.js", () => ({
  vaultCorsHeaders: mocks.vaultCorsHeaders,
  vaultRequestOrigin: mocks.vaultRequestOrigin,
}));

vi.mock("../../runtime/src/vault/import-http.js", () => ({
  isDirectLoopbackVaultImport: mocks.isDirectLoopbackVaultImport,
}));

import { VaultInvalidMaterialError } from "../../runtime/src/vault/service.js";
import { jobsHttpHandler } from "../../runtime/src/gateway/player-one-http/handler.js";

const TOKEN = "vault-capture-test-token"; // secret-scan-ok: test fixture

class CaptureResponse {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  // `Buffer.alloc` is Buffer<ArrayBuffer>; the parameter of `end` is a plain
  // Buffer (ArrayBufferLike), so the field has to be the wider one.
  body: Buffer = Buffer.alloc(0);

  setHeader(name: string, value: unknown) {
    this.headers[name] = value;
    return this;
  }

  writeHead(statusCode: number, headers?: Record<string, unknown>) {
    this.statusCode = statusCode;
    this.headers = { ...this.headers, ...(headers ?? {}) };
    return this;
  }

  end(body?: string | Buffer) {
    this.body =
      body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(body);
    return this;
  }
}

function request(method: string, url: string, body: Buffer): IncomingMessage {
  const req = Readable.from([body]) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/octet-stream",
    "content-length": String(body.length),
  };
  (req as unknown as { socket: { remoteAddress: string } }).socket = {
    remoteAddress: "127.0.0.1",
  };
  return req;
}

async function putCapture(nonce: string, material: Buffer): Promise<CaptureResponse> {
  const response = new CaptureResponse();
  await expect(
    jobsHttpHandler(
      request("PUT", `/__jobs__/vault/capture/${nonce}`, material),
      response as unknown as ServerResponse,
    ),
  ).resolves.toBe(true);
  return response;
}

function captureIntent(persist: Record<string, unknown> | undefined) {
  return {
    captureId: "capture-1",
    intent: {
      operation: "user-prompt",
      agentId: "main",
      projectId: "project-a",
      fieldId: "field-1",
      fieldLabel: "Hosting control panel password",
      persist,
    },
  };
}

describe("vault capture persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", TOKEN);
    mocks.vaultCorsHeaders.mockReturnValue({});
    mocks.vaultRequestOrigin.mockReturnValue("https://tenant.test");
    mocks.getVaultService.mockResolvedValue({});
    mocks.saveUserPromptVaultCredential.mockResolvedValue({
      name: "hosting-password",
      ref: { source: "vault", provider: "player-one", id: "item-1" },
      item: { id: "item-1", projectId: "project-a" },
    });
  });

  // Vault hardening (DECISIONS 39): the route used to default a missing kind to
  // secret-text on every capture, so a re-capture of a password or note under
  // the same name asked the vault to change its kind. The kind now travels only
  // when the prompt set it; the vault keeps an existing item's kind otherwise.
  it("passes the kind only when the prompt set one, so a re-capture keeps the item's kind", async () => {
    for (const [persist, kind] of [
      [{ name: "hosting-password" }, undefined],
      [{ name: "hosting-password", kind: "password" }, "password"],
    ] as const) {
      mocks.saveUserPromptVaultCredential.mockClear();
      mocks.vaultCaptureStoreConsume.mockReturnValue(captureIntent({ ...persist }));

      const response = await putCapture("nonce-kind", Buffer.from("a-real-password"));

      expect(response.statusCode).toBe(200);
      const [input] = mocks.saveUserPromptVaultCredential.mock.calls[0] as [Record<string, unknown>];
      expect(input.kind).toBe(kind);
    }
  });

  it("never gives a captured secret an expiry, whether or not the prompt asked to persist it", async () => {
    for (const persist of [undefined, { name: "hosting-password" }]) {
      mocks.saveUserPromptVaultCredential.mockClear();
      mocks.vaultCaptureStoreConsume.mockReturnValue(captureIntent(persist));

      const response = await putCapture("nonce-1", Buffer.from("a-real-password"));

      expect(response.statusCode).toBe(200);
      expect(mocks.saveUserPromptVaultCredential).toHaveBeenCalledTimes(1);
      const [input] = mocks.saveUserPromptVaultCredential.mock.calls[0] as [
        Record<string, unknown>,
      ];
      expect(input.expiresAt).toBeUndefined();
    }
  });

  it("maps VaultInvalidMaterialError to 400 invalid_material on both capture and loopback import routes", async () => {
    mocks.vaultCaptureStoreConsume.mockReturnValue(captureIntent({ name: "bad-key", kind: "api-key" }));
    mocks.saveUserPromptVaultCredential.mockRejectedValueOnce(
      new VaultInvalidMaterialError("api-key", "multiline_not_allowed"),
    );

    const captureResponse = await putCapture("nonce-invalid", Buffer.from("line1\nline2"));
    expect(captureResponse.statusCode).toBe(400);
    expect(JSON.parse(captureResponse.body.toString("utf8"))).toEqual({
      error: "invalid_material",
      message: "Vault api-key values must be a single line and cannot contain line breaks.",
    });

    mocks.isDirectLoopbackVaultImport.mockReturnValue(true);
    mocks.vaultAgentImportStoreConsume.mockReturnValue({
      captureId: "import-1",
      intent: {
        context: { agentId: "worker-a", projectId: "project-a" },
        metadata: { name: "bad-import", kind: "api-key" },
      },
    });
    mocks.saveAgentImportedVaultCredential.mockRejectedValueOnce(
      new VaultInvalidMaterialError("api-key", "multiline_not_allowed"),
    );

    const importReq = Readable.from([Buffer.from("line1\nline2")]) as unknown as IncomingMessage;
    importReq.method = "PUT";
    importReq.url = "/__jobs__/vault/import";
    importReq.headers = {
      "content-type": "application/octet-stream",
      "x-player-one-vault-import-capability": "agent-import:cap",
      "x-player-one-vault-runtime-identity": "uid:22001",
    };
    const importResponse = new CaptureResponse();
    await expect(
      jobsHttpHandler(importReq, importResponse as unknown as ServerResponse),
    ).resolves.toBe(true);
    expect(importResponse.statusCode).toBe(400);
    expect(JSON.parse(importResponse.body.toString("utf8"))).toEqual({
      error: "invalid_material",
      message: "Vault api-key values must be a single line and cannot contain line breaks.",
    });
  });

  it("preserves existing grants on capture replace and delegates initial access to createItem on create", async () => {
    const createItem = vi.fn().mockResolvedValue({
      id: "item-created",
      projectId: "project-a",
      accessMode: "owner-managed",
      creator: { principalType: "operator", principalId: "operator-ui", projectId: "project-a" },
      status: "active",
      currentVersion: 1,
      policyEpoch: 1,
      createdAt: 1,
      updatedAt: 1,
      metadata: { kind: "api-key", title: "Created key", tags: [], aliases: [] },
    });
    const replaceItem = vi.fn().mockResolvedValue({
      id: "item-existing",
      projectId: "project-a",
      accessMode: "operator-managed",
      creator: { principalType: "operator", principalId: "operator-ui", projectId: "project-a" },
      status: "active",
      currentVersion: 2,
      policyEpoch: 1,
      createdAt: 1,
      updatedAt: 2,
      metadata: { kind: "oauth-bundle", title: "Existing item", tags: [], aliases: [] },
    });
    const grantItem = vi.fn();
    const listItemGrants = vi.fn();
    mocks.getVaultService.mockResolvedValue({
      createItem,
      replaceItem,
      grantItem,
      listItemGrants,
    });

    mocks.vaultCaptureStoreConsume.mockReturnValueOnce({
      captureId: "capture-replace",
      intent: {
        operation: "replace",
        projectId: "project-a",
        itemId: "item-existing",
        metadata: { kind: "oauth-bundle", title: "Existing item", tags: [], aliases: [] },
      },
    });
    const replaceResponse = await putCapture("nonce-replace", Buffer.from("updated-value"));
    expect(replaceResponse.statusCode).toBe(200);
    expect(replaceItem).toHaveBeenCalledTimes(1);
    expect(listItemGrants).not.toHaveBeenCalled();
    expect(grantItem).not.toHaveBeenCalled();

    mocks.vaultCaptureStoreConsume.mockReturnValueOnce({
      captureId: "capture-create",
      intent: {
        operation: "create",
        projectId: "project-a",
        metadata: { kind: "api-key", title: "Created key", tags: [], aliases: [] },
      },
    });
    const createResponse = await putCapture("nonce-create", Buffer.from("new-value"));
    expect(createResponse.statusCode).toBe(200);
    expect(createItem).toHaveBeenCalledTimes(1);
    expect(listItemGrants).not.toHaveBeenCalled();
    expect(grantItem).not.toHaveBeenCalled();
  });
});
