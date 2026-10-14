/**
 * The `/__jobs__/` prefix is the plugin HTTP handler's; every path under it
 * that is not one of its named routes used to fall into a static-UI branch
 * that served `plugin/../ui/dist`, a directory no deployment has (the image
 * ships no UI, and on bare metal the runtime's control UI serves the app from
 * another directory). Every such request answered 500: the SPA fallback read a
 * file that was not there outside its try/catch, and the plugin route
 * dispatcher turned the ENOENT into `Internal Server Error` (#651, verify-61).
 *
 * The branch is gone. This pins what replaced it: the handler DECLINES an
 * unmatched path (resolves false) and writes nothing to the response, so the
 * runtime answers its own not-found. The control is a route the handler does
 * own, answered on the same response fixture, so "nothing was written" is a
 * measured absence and not an inert fixture.
 *
 * The mock scaffolding is the one `workspace-upload-http.test.ts` uses: it is
 * what makes the handler importable without opening a real store.
 */
import { Readable } from "node:stream";
import * as nodeFsSync from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";

import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  managedRoot: `${process.env.TEMP ?? process.env.TMP ?? process.cwd()}/player-one-workspace-upload-http-${process.pid}`,
  workspacePath: "",
  committedBytes: Buffer.alloc(0),
}));

const mocks = vi.hoisted(() => ({
  workspaceGet: vi.fn(),
  writeWorkspaceFileFromLocalPath: vi.fn(),
}));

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

class CaptureResponse {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  writes = 0;
  body = "";

  writeHead(statusCode: number, headers?: Record<string, unknown>) {
    this.statusCode = statusCode;
    this.headers = headers ?? {};
    this.writes += 1;
    return this;
  }

  setHeader(name: string, value: unknown) {
    this.headers[name] = value;
    this.writes += 1;
    return this;
  }

  end(body?: string | Buffer) {
    this.body = body === undefined ? "" : body.toString();
    this.writes += 1;
    return this;
  }
}

function request(method: string, url: string): IncomingMessage {
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {};
  return req;
}

const DECLINED_PATHS = [
  "/__jobs__",
  "/__jobs__/",
  "/__jobs__/index.html",
  "/__jobs__/app.js",
  "/__jobs__/assets/index-abc123.css",
  "/__jobs__/does-not-exist",
  "/__jobs__/nested/does/not/exist",
];

describe("the /__jobs__ handler and the paths it does not own", () => {
  for (const pathname of DECLINED_PATHS) {
    it(`declines ${pathname} without writing to the response`, async () => {
      const response = new CaptureResponse();
      await expect(
        jobsHttpHandler(request("GET", pathname), response as unknown as ServerResponse),
      ).resolves.toBe(false);
      expect(response.writes).toBe(0);
      expect(response.statusCode).toBe(0);
      expect(response.body).toBe("");
    });
  }

  it("still answers a route it owns on the same fixture (the control for the absence above)", async () => {
    const response = new CaptureResponse();
    await expect(
      jobsHttpHandler(
        request("OPTIONS", "/__jobs__/workspace-file"),
        response as unknown as ServerResponse,
      ),
    ).resolves.toBe(true);
    expect(response.writes).toBeGreaterThan(0);
    expect(response.statusCode).toBe(204);
  });

  it("declines a path outside the prefix too", async () => {
    const response = new CaptureResponse();
    await expect(
      jobsHttpHandler(request("GET", "/index.html"), response as unknown as ServerResponse),
    ).resolves.toBe(false);
    expect(response.writes).toBe(0);
  });

  it("carries no static-UI branch any more", () => {
    const source = nodeFsSync.readFileSync(
      nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../../runtime/src/gateway/player-one-http/handler.ts"),
      "utf8",
    );
    for (const marker of ["ui/dist", "sendIndexHtml", "index.html"]) {
      expect(source, marker).not.toContain(marker);
    }
  });
});
