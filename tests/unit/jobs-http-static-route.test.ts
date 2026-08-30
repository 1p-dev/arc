/**
 * The `/__jobs__/` prefix is the plugin HTTP handler's; every path under it
 * that is not one of its named routes used to fall into a static-UI branch
 * that served `plugin/../ui/dist`, a directory no deployment has (the image
 * ships no UI, and on bare metal the gateway's control UI serves the app from
 * another directory). Every such request answered 500: the SPA fallback read a
 * file that was not there outside its try/catch, and the plugin route
 * dispatcher turned the ENOENT into `Internal Server Error` (#651, verify-61).
 *
 * The branch is gone. This pins what replaced it: the handler DECLINES an
 * unmatched path (resolves false) and writes nothing to the response, so the
 * gateway answers its own not-found. The control is a route the handler does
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
  managedRoot: `${process.env.TEMP ?? process.env.TMP ?? process.cwd()}/easy-workspace-upload-http-${process.pid}`,
  workspacePath: "",
  committedBytes: Buffer.alloc(0),
}));

const mocks = vi.hoisted(() => ({
  workspaceGet: vi.fn(),
  writeWorkspaceFileFromLocalPath: vi.fn(),
}));

vi.mock("easy/plugin-sdk/infra-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/infra-runtime")>()),
  resolveManagedEasyTmpDir: () => state.managedRoot,
}));

vi.mock("../../easyclaw/src/workspaces/manager.js", () => ({
  workspaceGet: mocks.workspaceGet,
}));

vi.mock("../../easyclaw/src/workspaces/files.js", () => ({
  writeWorkspaceFileFromLocalPath: mocks.writeWorkspaceFileFromLocalPath,
}));

vi.mock("easy/plugin-sdk/easy-paths", () => ({
  getStateDir: () => state.managedRoot,
}));

vi.mock("easy/plugin-sdk/easy-paths", () => ({
  getConfigPath: () => nodePath.join(state.managedRoot, "openclaw.json"),
  statePath: (...parts: string[]) => nodePath.join(state.managedRoot, ...parts),
}));

// One double, not two: `easy/plugin-sdk/easy-voice` now carries the call
// registry, the credential store AND the per-agent voice config, so a second
// `vi.mock` on that specifier would silently replace the first.
vi.mock("easy/plugin-sdk/easy-voice", () => ({
  endVoiceSession: vi.fn(),
  getVoiceSession: vi.fn(),
  recordVoiceCallEnded: vi.fn(),
  primeVoiceCall: vi.fn(),
  startVoiceSession: vi.fn(),
  listVoiceCredentials: vi.fn(),
  removeVoiceCredential: vi.fn(),
  resolveVoiceCredentials: vi.fn(),
  setAgentVoiceConfig: vi.fn(),
  getVoiceBotPublicUrl: vi.fn(),
  // http-handler binds this statically now: the lazy `require` of the same
  // module it already imported eagerly folded into the import with the move.
  hasVoiceBotUrl: vi.fn(() => false),
  linkVoiceCredentialRef: vi.fn(),
}));

vi.mock("../../easyclaw/src/workspaces/pptx-preview.js", () => ({
  isPowerPointPath: vi.fn(),
  renderPowerPointPreviewPdf: vi.fn(),
}));

vi.mock("../../easyclaw/src/vault/secret-transport.js", () => ({
  ttlForAgent: vi.fn(),
  vaultInvalidate: vi.fn(),
  vaultStore: vi.fn(),
}));

vi.mock("../../easyclaw/src/vault/user-prompt-vault.js", () => ({
  InvalidCredentialNameError: class InvalidCredentialNameError extends Error {},
  saveAgentImportedVaultCredential: vi.fn(),
  saveUserPromptVaultCredential: vi.fn(),
}));

vi.mock("../../easyclaw/src/agents/tools/oc-vault-manage-tool.js", () => ({
  createOcVaultManageTool: vi.fn(),
}));

vi.mock("../../easyclaw/src/vault/access.js", () => ({
  resolveDefaultAgentId: vi.fn(),
}));

vi.mock("easy/plugin-sdk/easy-site-settings", () => ({
  readSiteSettings: vi.fn(),
}));

vi.mock("../../easyclaw/src/branding/materialise.js", () => ({
  readBrandingIndex: vi.fn(),
}));

vi.mock("../../easyclaw/src/workspaces/file-cache.js", () => ({
  buildWorkspaceFileEtag: vi.fn(),
  WORKSPACE_FILE_CACHE_CONTROL: "no-store",
}));

vi.mock("easy/plugin-sdk/device-bootstrap", () => ({
  issueDeviceBootstrapToken: vi.fn(),
}));

vi.mock("easy/plugin-sdk/vault", () => ({
  getVaultService: vi.fn(),
}));

vi.mock("../../easyclaw/src/vault/capture.js", () => ({
  VAULT_CAPTURE_MAX_BYTES: 1024,
  vaultAgentImportStore: vi.fn(),
  vaultCaptureStore: vi.fn(),
}));

vi.mock("../../easyclaw/src/vault/cors.js", () => ({
  vaultCorsHeaders: vi.fn(),
  vaultRequestOrigin: vi.fn(),
}));

vi.mock("../../easyclaw/src/vault/import-http.js", () => ({
  isDirectLoopbackVaultImport: vi.fn(),
}));

import { jobsHttpHandler } from "../../plugin/src/http-handler.js";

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
      nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../../plugin/src/http-handler.ts"),
      "utf8",
    );
    for (const marker of ["ui/dist", "sendIndexHtml", "index.html"]) {
      expect(source, marker).not.toContain(marker);
    }
  });
});
