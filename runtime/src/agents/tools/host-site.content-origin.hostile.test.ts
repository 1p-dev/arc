/**
 * Agent-made pages never run on the operator UI's origin (1p-dev/arc#61). The
 * UI keeps the device's signing key in its origin's storage, so a hosted page,
 * or an inline `serve_file` page, is served on the content host, sent there
 * from any other host, or, with no content address, sandboxed to an opaque
 * origin. Driven through a real HTTP server with the gateway's gate in front,
 * so headers merge as they do in production.
 */
import * as fs from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceGet = vi.hoisted(() => vi.fn());
const loopbackRuns = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("../../workspaces/manager.js", () => ({ workspaceGet: (id: string) => workspaceGet(id) }));
vi.mock("../../workspaces/access.js", () => ({
  requireWorkspaceBasePathAccess: vi.fn(),
  requireWorkspacePathAccess: vi.fn(),
}));
vi.mock("./host-app/supervisor.js", () => ({
  appLogs: vi.fn(),
  appRuntime: vi.fn(),
  defaultSpawn: vi.fn(),
  launchApp: vi.fn(),
  restartApp: vi.fn(),
  stopApp: vi.fn(),
}));
vi.mock("../../platform/player-one-admin/client.js", () => ({ createPlayerOneAdminClientFromEnv: () => null }));
vi.mock("./host-app/player-one-admin-binding.js", () => ({
  ensureStableBinding: vi.fn(),
  releasePublicAllocation: vi.fn(),
  describePublicUrl: vi.fn(() => ({ publicUrl: null })),
  liveBindingsFor: vi.fn(async () => undefined),
}));
vi.mock("../../gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  createLoopbackGatewaySubagentBackend: vi.fn(async () => ({
    kind: "loopback",
    run: async (runRequest: Record<string, unknown>) => {
      loopbackRuns.push(runRequest);
      return { runId: "run-1" };
    },
    close: async () => undefined,
  })),
  shouldFallbackToLoopbackSubagent: () => false,
}));

const { HOST_SITE_POST_TOKEN_HEADER } = await import("../../canon/wire-headers.js");
const {
  CONTENT_URL_ENV_NAME,
  HOSTED_DOCUMENT_SANDBOX_CSP,
  answerContentHostRequest,
  isContentHostRequest,
  setContentHostHandler,
} = await import("../../gateway/content-origin.js");
const { initHostSite, __resetHostSiteStateForTests } = await import("./host-site.js");
const { removeServedFile, serveFilePath, serveFileHttpHandler } = await import("./serve-file.js");

const MOUNT_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const POST_TOKEN = "post-token-for-the-test-mount"; // secret-scan-ok -- fixture
const OWNER = "agent:main:aa:11111111-2222-3333-4444-555555555555";
const UI_HOST = "tenant.example";
const CONTENT_HOST = "pages.example";
const CONTENT = `https://${CONTENT_HOST}`;

let server: Server;
let port = 0;
let root = "";
const served: string[] = [];

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

/** One request to the test server, with the Host header a browser would send. */
function ask(
  host: string,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: options.method ?? "GET",
        headers: { host, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

async function serveInline(
  name: string,
  body: string,
  opts: { disposition?: "inline" | "attachment"; contentType?: string } = {},
): Promise<string> {
  const file = path.join(root, "served", name);
  await fs.writeFile(file, body, "utf-8");
  const entry = serveFilePath(file, {
    filename: name,
    disposition: opts.disposition ?? "inline",
    servedFor: "test",
    ...(opts.contentType === undefined ? {} : { contentType: opts.contentType }),
  });
  served.push(entry.token);
  return entry.token;
}

beforeAll(async () => {
  // The gateway's gate, as server-http.ts runs it: the content host answers
  // /__files__/ and nothing else, every other host reaches the route.
  setContentHostHandler(serveFileHttpHandler);
  server = createServer((req, res) => {
    void (isContentHostRequest(req) ? answerContentHostRequest(req, res) : serveFileHttpHandler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  setContentHostHandler(undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  __resetHostSiteStateForTests();
  loopbackRuns.length = 0;
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `https://${UI_HOST}`);
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-site-content-origin-")));
  const stateDir = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  await fs.mkdir(path.join(workspace, "site", "data"), { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(path.join(root, "served"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, "site", "index.html"),
    '<!doctype html><html><head><title>t</title></head><body><script src="__1p.js"></script></body></html>',
    "utf-8",
  );
  await fs.writeFile(
    path.join(workspace, "site", "logo.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
    "utf-8",
  );
  await fs.writeFile(path.join(workspace, "site", "app.js"), "export const x = 1;", "utf-8");
  await fs.writeFile(path.join(workspace, "site", "data", "items.json"), "[1,2]", "utf-8");
  workspaceGet.mockResolvedValue({ id: "ws-1", localPath: workspace });
  const registry = {
    [MOUNT_ID]: {
      id: MOUNT_ID,
      kind: "static",
      workspaceId: "ws-1",
      dirPath: "site",
      createdAt: 1_755_000_000_000,
      postToken: POST_TOKEN,
      ownerSessionKey: OWNER,
    },
  };
  await fs.writeFile(path.join(stateDir, "site-mounts.json"), `${JSON.stringify(registry, null, 2)}\n`, "utf-8");
  initHostSite(stateDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const token of served.splice(0)) {
    removeServedFile(token);
  }
  __resetHostSiteStateForTests();
  await fs.rm(root, { recursive: true, force: true });
});

describe("with a content address, a hosted site lives on the content host only", () => {
  beforeEach(() => {
    vi.stubEnv(CONTENT_URL_ENV_NAME, CONTENT);
  });

  it("sends every path of a site asked for on the UI's host to the same path on the content host, query kept", async () => {
    for (const requestPath of [
      `/__files__/${MOUNT_ID}/`,
      `/__files__/${MOUNT_ID}/index.html?tab=2&x=%20`,
      `/__files__/${MOUNT_ID}/app.js`,
      `/__files__/${MOUNT_ID}/__1p.js`,
      `/__files__/${MOUNT_ID}`,
    ]) {
      const res = await ask(UI_HOST, requestPath);
      expect(res.status, requestPath).toBe(307);
      expect(res.headers.location, requestPath).toBe(`${CONTENT}${requestPath}`);
      expect(res.headers["cache-control"], requestPath).toBe("no-store");
      expect(res.body, requestPath).not.toContain("<script");
    }
  });

  it("never sends a request anywhere but the content host, whatever the request line says", async () => {
    for (const requestPath of [`//evil.test/__files__/${MOUNT_ID}/`, `http://evil.test/__files__/${MOUNT_ID}/x`]) {
      const res = await ask(UI_HOST, requestPath);
      expect(res.status, requestPath).toBe(307);
      expect(new URL(String(res.headers.location)).origin, requestPath).toBe(CONTENT);
    }
  });

  it("answers an unknown or expired id on the UI's host as missing, not with a redirect", async () => {
    const res = await ask(UI_HOST, "/__files__/ffffffffffffffffffffffffffffffff/");
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  it("serves the site on the content host as written: no sandbox, the viewport and location report added", async () => {
    const page = await ask(CONTENT_HOST, `/__files__/${MOUNT_ID}/`);
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toBeUndefined();
    expect(page.headers["access-control-allow-origin"]).toBeUndefined();
    expect(page.body).toContain('name="viewport"');
    expect(page.body).toContain('data-player-one="location"');
    const json = await ask(CONTENT_HOST, `/__files__/${MOUNT_ID}/data/items.json`);
    expect(json.status).toBe(200);
    expect(json.body).toBe("[1,2]");
  });

  it("takes a post from the site's own page on the content host", async () => {
    const res = await ask(CONTENT_HOST, `/__files__/${MOUNT_ID}/__post__`, {
      method: "POST",
      headers: { origin: CONTENT, "content-type": "application/json", [HOST_SITE_POST_TOKEN_HEADER]: POST_TOKEN },
      body: JSON.stringify({ kind: "message", text: "picked" }),
    });
    expect(res.status).toBe(200);
    expect(loopbackRuns).toEqual([expect.objectContaining({ sessionKey: OWNER, message: "picked" })]);
  });

  it("refuses a post from an opaque origin once pages have a host of their own", async () => {
    const res = await ask(CONTENT_HOST, `/__files__/${MOUNT_ID}/__post__`, {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json", [HOST_SITE_POST_TOKEN_HEADER]: POST_TOKEN },
      body: JSON.stringify({ kind: "message", text: "x" }),
    });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(loopbackRuns).toEqual([]);
  });

  it("answers nothing but /__files__/ on the content host: no UI, no API, no instance transfer, no way around", async () => {
    for (const requestPath of [
      "/",
      "/index.html",
      "/api/sessions",
      "/__jobs__/workspace-file?workspaceId=ws-1&path=site/index.html",
      "/__avatars__/main",
      "/__files__/../api/sessions",
      `/__files__/%2e%2e/api/sessions`,
      `/__files__/xfer_${"a".repeat(64)}/part`,
    ]) {
      const res = await ask(CONTENT_HOST, requestPath);
      expect(res.status, requestPath).toBe(404);
    }
    // The UI's host still reaches the instance transfer (answered as not set up here).
    const transfer = await ask(UI_HOST, `/__files__/xfer_${"a".repeat(64)}/part`);
    expect(transfer.status).toBe(503);
  });

  it("sends an inline serve_file page there too, serves pictures on either host, and downloads on the UI's host only", async () => {
    const page = await serveInline("note.html", "<script>alert(1)</script>");
    const svg = await serveInline("chart.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
    const png = await serveInline("qr.png", "png-bytes");
    const download = await serveInline("export.html", "<script>1</script>", { disposition: "attachment" });
    for (const token of [page, svg]) {
      const res = await ask(UI_HOST, `/__files__/${token}/x`);
      expect(res.status, token).toBe(307);
      expect(res.headers.location, token).toBe(`${CONTENT}/__files__/${token}/x`);
      const there = await ask(CONTENT_HOST, `/__files__/${token}/x`);
      expect(there.status, token).toBe(200);
    }
    const picture = await ask(UI_HOST, `/__files__/${png}`);
    expect(picture.status).toBe(200);
    expect(picture.body).toBe("png-bytes");
    const saved = await ask(UI_HOST, `/__files__/${download}`);
    expect(saved.status).toBe(200);
    expect(saved.headers["content-disposition"]).toMatch(/^attachment;/);
    // A hosted page shows a served picture by its root-relative link, so the content host serves it too;
    // a download (a backup part is one) is never answered there.
    const pictureThere = await ask(CONTENT_HOST, `/__files__/${png}`);
    expect(pictureThere.status).toBe(200);
    expect(pictureThere.body).toBe("png-bytes");
    expect((await ask(CONTENT_HOST, `/__files__/${download}`)).status).toBe(404);
  });

  it("sends a serve there whatever type the agent names for it, unless the type is known to be inert", async () => {
    for (const contentType of [
      "text/plain, text/html",
      "image/png,text/html",
      "TEXT/HTML",
      "application/x-unknown",
      "text/xml",
    ]) {
      const token = await serveInline("page.txt", "<script>alert(1)</script>", { contentType });
      const res = await ask(UI_HOST, `/__files__/${token}`);
      expect(res.status, contentType).toBe(307);
      expect(res.body, contentType).not.toContain("<script");
    }
    const inert = await serveInline("notes.txt", "<script>alert(1)</script>", {
      contentType: "text/plain; charset=utf-8",
    });
    expect((await ask(UI_HOST, `/__files__/${inert}`)).status).toBe(200);
  });
});

describe("with no content address, a hosted page is sandboxed to an opaque origin", () => {
  it("serves the site's documents under a sandbox without allow-same-origin, and its files readable cross-origin", async () => {
    for (const requestPath of [`/__files__/${MOUNT_ID}/`, `/__files__/${MOUNT_ID}/logo.svg`]) {
      const res = await ask(UI_HOST, requestPath);
      expect(res.status, requestPath).toBe(200);
      expect(res.headers["content-security-policy"], requestPath).toBe(HOSTED_DOCUMENT_SANDBOX_CSP);
      expect(String(res.headers["content-security-policy"])).not.toContain("allow-same-origin");
    }
    // The page's origin is opaque, so its fetches and module scripts are cross-origin.
    for (const requestPath of [
      `/__files__/${MOUNT_ID}/app.js`,
      `/__files__/${MOUNT_ID}/data/items.json`,
      `/__files__/${MOUNT_ID}/__1p.js`,
    ]) {
      const res = await ask(UI_HOST, requestPath, { headers: { origin: "null" } });
      expect(res.status, requestPath).toBe(200);
      expect(res.headers["access-control-allow-origin"], requestPath).toBe("*");
      expect(res.headers["content-security-policy"], requestPath).toBeUndefined();
    }
  });

  it("sandboxes an inline serve_file page, and leaves a picture and a download as they were", async () => {
    const page = await serveInline("note.html", "<script>alert(1)</script>");
    const png = await serveInline("qr.png", "png-bytes");
    const download = await serveInline("export.html", "<script>1</script>", { disposition: "attachment" });
    expect((await ask(UI_HOST, `/__files__/${page}`)).headers["content-security-policy"]).toBe(
      HOSTED_DOCUMENT_SANDBOX_CSP,
    );
    expect((await ask(UI_HOST, `/__files__/${png}`)).headers["content-security-policy"]).toBeUndefined();
    expect((await ask(UI_HOST, `/__files__/${download}`)).headers["content-security-policy"]).toBeUndefined();
  });

  it("sandboxes a serve whatever type the agent names for it, unless the type is known to be inert", async () => {
    for (const contentType of ["text/plain, text/html", "image/png,text/html", "application/x-unknown"]) {
      const token = await serveInline("page.txt", "<script>alert(1)</script>", { contentType });
      const res = await ask(UI_HOST, `/__files__/${token}`);
      expect(res.status, contentType).toBe(200);
      expect(res.headers["content-security-policy"], contentType).toBe(HOSTED_DOCUMENT_SANDBOX_CSP);
    }
  });

  it("lets the sandboxed page's shim post: the browser's check is answered, and the post needs the token", async () => {
    const preflight = await ask(UI_HOST, `/__files__/${MOUNT_ID}/__post__`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "POST",
        "access-control-request-headers": `content-type, ${HOST_SITE_POST_TOKEN_HEADER}`,
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("null");
    expect(String(preflight.headers["access-control-allow-headers"])).toContain(HOST_SITE_POST_TOKEN_HEADER);

    const posted = await ask(UI_HOST, `/__files__/${MOUNT_ID}/__post__`, {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json", [HOST_SITE_POST_TOKEN_HEADER]: POST_TOKEN },
      body: JSON.stringify({ kind: "reply", text: "blue" }),
    });
    expect(posted.status).toBe(200);
    expect(posted.headers["access-control-allow-origin"]).toBe("null");
    expect(loopbackRuns).toHaveLength(1);

    const refusals: Array<Record<string, string>> = [
      {
        origin: "null",
        "content-type": "application/json",
        [HOST_SITE_POST_TOKEN_HEADER]: "wrong-token-of-same-size!!!!!",
      },
      { origin: "null", "content-type": "application/json" },
      { origin: "https://evil.test", "content-type": "application/json", [HOST_SITE_POST_TOKEN_HEADER]: POST_TOKEN },
    ];
    for (const headers of refusals) {
      const refused = await ask(UI_HOST, `/__files__/${MOUNT_ID}/__post__`, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "message", text: "x" }),
      });
      expect(refused.status, JSON.stringify(headers)).toBeGreaterThanOrEqual(400);
    }
    expect(loopbackRuns).toHaveLength(1);
  });

  it("answers the browser's check only for a mount's __post__", async () => {
    const preflight = { origin: "null", "access-control-request-method": "POST" };
    const other = await ask(UI_HOST, `/__files__/${MOUNT_ID}/index.html`, { method: "OPTIONS", headers: preflight });
    expect(other.headers["access-control-allow-origin"]).not.toBe("null");
    const unknown = await ask(UI_HOST, "/__files__/ffffffffffffffffffffffffffffffff/__post__", {
      method: "OPTIONS",
      headers: preflight,
    });
    expect(unknown.status).toBe(404);
  });

  it("treats a content address on the UI's own host as none, so pages stay sandboxed rather than unreachable", async () => {
    vi.stubEnv(CONTENT_URL_ENV_NAME, `https://${UI_HOST}`);
    const res = await ask(UI_HOST, `/__files__/${MOUNT_ID}/`);
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toBe(HOSTED_DOCUMENT_SANDBOX_CSP);
  });
});
