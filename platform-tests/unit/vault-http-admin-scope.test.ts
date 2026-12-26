import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  managedRoot: "",
}));

const mocks = vi.hoisted(() => ({
  createOcVaultManageTool: vi.fn(),
  vaultCaptureStoreBegin: vi.fn(),
  vaultCorsHeaders: vi.fn(),
  vaultRequestOrigin: vi.fn(),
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

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => state.managedRoot,
  resolvePlayerOneConfigPath: () => nodePath.join(state.managedRoot, "1p.json"),
  playerOneStatePath: (...parts: string[]) => nodePath.join(state.managedRoot, ...parts),
}));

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
  saveAgentImportedVaultCredential: vi.fn(),
  saveUserPromptVaultCredential: vi.fn(),
}));

vi.mock("../../runtime/src/agents/tools/oc-vault-manage-tool.js", () => ({
  createOcVaultManageTool: mocks.createOcVaultManageTool,
}));

vi.mock("../../runtime/src/vault/access.js", () => ({
  resolveDefaultAgentId: vi.fn(() => "main"),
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
  getVaultService: vi.fn(),
}));

vi.mock("../../runtime/src/vault/capture.js", () => ({
  VAULT_CAPTURE_MAX_BYTES: 1024,
  vaultAgentImportStore: { consume: vi.fn() },
  vaultCaptureStore: { begin: mocks.vaultCaptureStoreBegin, consume: vi.fn() },
}));

vi.mock("../../runtime/src/vault/cors.js", () => ({
  vaultCorsHeaders: mocks.vaultCorsHeaders,
  vaultRequestOrigin: mocks.vaultRequestOrigin,
}));

vi.mock("../../runtime/src/vault/import-http.js", () => ({
  isDirectLoopbackVaultImport: vi.fn(() => false),
}));

import { jobsHttpHandler } from "../../runtime/src/gateway/player-one-http/handler.js";

const GATEWAY_TOKEN = "vault-admin-scope-gateway-token"; // secret-scan-ok: test fixture
const WRITE_DEVICE_TOKEN = "paired-device-write-only-token"; // secret-scan-ok: test fixture
const ADMIN_DEVICE_TOKEN = "paired-device-admin-scope-token"; // secret-scan-ok: test fixture

class MockResponse {
  statusCode = 0;
  headers: Record<string, unknown> = {};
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
    this.body = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body);
    return this;
  }
}

async function postVault(pathname: string, token: string, body: Record<string, unknown>): Promise<MockResponse> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const req = Readable.from([payload]) as unknown as IncomingMessage;
  req.method = "POST";
  req.url = `/__jobs__/vault/${pathname}`;
  req.headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "content-length": String(payload.length),
  };
  (req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: "127.0.0.1" };
  const res = new MockResponse();
  await expect(jobsHttpHandler(req, res as unknown as ServerResponse)).resolves.toBe(true);
  return res;
}

describe("vault HTTP endpoints require operator.admin scope for paired devices", () => {
  beforeAll(() => {
    state.managedRoot = mkdtempSync(nodePath.join(tmpdir(), "vault-http-admin-scope-"));
    mkdirSync(nodePath.join(state.managedRoot, "devices"), { recursive: true });
    writeFileSync(
      nodePath.join(state.managedRoot, "devices", "paired.json"),
      JSON.stringify({
        "device-write": {
          tokens: {
            operator: {
              token: WRITE_DEVICE_TOKEN,
              scopes: ["operator.write"],
            },
          },
        },
        "device-admin": {
          tokens: {
            operator: {
              token: ADMIN_DEVICE_TOKEN,
              scopes: ["operator.admin"],
            },
          },
        },
      }),
    );
  });

  afterAll(() => {
    if (state.managedRoot) {
      rmSync(state.managedRoot, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", GATEWAY_TOKEN);
    mocks.vaultCorsHeaders.mockReturnValue({});
    mocks.vaultRequestOrigin.mockReturnValue("https://tenant.test");
    mocks.createOcVaultManageTool.mockReturnValue({
      execute: vi.fn().mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }),
    });
    mocks.vaultCaptureStoreBegin.mockReturnValue({
      captureId: "cap-1",
      nonce: "nonce-1",
      expiresAt: Date.now() + 60_000,
      maxBytes: 1024,
    });
  });

  it("rejects paired write-only device tokens on /vault/admin and /vault/capture/begin", async () => {
    const adminRes = await postVault("admin", WRITE_DEVICE_TOKEN, { action: "status" });
    expect(adminRes.statusCode).toBe(401);
    expect(mocks.createOcVaultManageTool).not.toHaveBeenCalled();

    const captureRes = await postVault("capture/begin", WRITE_DEVICE_TOKEN, {
      operation: "create",
      metadata: { kind: "api-key", title: "Key", tags: [], aliases: [] },
    });
    expect(captureRes.statusCode).toBe(401);
    expect(mocks.vaultCaptureStoreBegin).not.toHaveBeenCalled();
  });

  it("allows paired operator.admin device tokens and the shared gateway token", async () => {
    const adminRes = await postVault("admin", ADMIN_DEVICE_TOKEN, { action: "status" });
    expect(adminRes.statusCode).toBe(200);
    expect(mocks.createOcVaultManageTool).toHaveBeenCalledTimes(1);

    const captureRes = await postVault("capture/begin", ADMIN_DEVICE_TOKEN, {
      operation: "create",
      metadata: { kind: "api-key", title: "Key", tags: [], aliases: [] },
    });
    expect(captureRes.statusCode).toBe(200);
    expect(mocks.vaultCaptureStoreBegin).toHaveBeenCalledTimes(1);

    const gatewayRes = await postVault("admin", GATEWAY_TOKEN, { action: "status" });
    expect(gatewayRes.statusCode).toBe(200);
  });
});
