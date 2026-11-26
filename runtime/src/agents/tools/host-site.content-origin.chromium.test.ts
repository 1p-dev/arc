/**
 * A hosted page cannot read the operator's device identity (1p-dev/arc#61), in
 * a real browser. A stand-in for the operator UI on one origin keeps a fake
 * signing key in local storage under the UI's own key name, frames a hosting
 * mount the way the preview pane does (`allow-scripts allow-same-origin`), and
 * the same mount is opened in a tab of its own, at its old address on the UI's
 * host. The page's script tries the UI's storage both ways and reports what it
 * saw. With a content address the page lands on that origin, with its own
 * storage; without one it runs sandboxed, with an opaque origin, and its module
 * scripts, its fetches of its own files and its PlayerOne posts still work.
 * Skipped, saying so, on a host without Chromium.
 */
import * as fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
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

// The test setup gives each run a home of its own, where Playwright's registry is empty; a development box keeps
// its browsers under the real user's home, and the image has its own under /opt.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(os.userInfo().homedir, ".cache", "ms-playwright");
const { chromium } = await import("playwright-core");
const { resolvePdfChromium } = await import("../../workspaces/pdf-export/chromium-pdf.runtime.js");
const executablePath = resolvePdfChromium();

const { CONTENT_URL_ENV_NAME, answerContentHostRequest, isContentHostRequest, setContentHostHandler } =
  await import("../../gateway/content-origin.js");
const { initHostSite, __resetHostSiteStateForTests } = await import("./host-site.js");
const { serveFileHttpHandler } = await import("./serve-file.js");

const MOUNT_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const POST_TOKEN = "post-token-for-the-test-mount"; // secret-scan-ok -- fixture
const OWNER = "agent:main:aa:11111111-2222-3333-4444-555555555555";
/** The UI's own name for the identity (ui/src/gateway/device-identity.ts). */
const IDENTITY_KEY = "agency-device-identity-v1";
const FAKE_KEY = "FAKE-PRIVATE-KEY-FOR-THE-TEST"; // secret-scan-ok -- fixture
const CONTENT_NAME = "pages.test";

/** The hosted page: it tries the UI's storage from inside, and reports what it saw. */
const HOSTED_PAGE = `<!doctype html><html><head><title>hosted</title></head><body>
<script src="__1p.js"></script>
<script type="module" src="app.js"></script>
<script>
(async () => {
  const report = { origin: self.origin };
  const read = (fn) => { try { return fn(); } catch (e) { return "threw:" + e.name; } };
  report.identity = read(() => localStorage.getItem(${JSON.stringify(IDENTITY_KEY)}));
  report.parentIdentity = window.parent === window ? "no-parent" : read(() => window.parent.localStorage.getItem(${JSON.stringify(IDENTITY_KEY)}));
  report.ownStorage = read(() => { localStorage.setItem("mine", "1"); return localStorage.getItem("mine"); });
  report.cookie = read(() => document.cookie);
  report.fetched = await fetch("data/items.json").then((r) => r.text(), (e) => "failed:" + e.message);
  for (let i = 0; i < 40 && !window.moduleRan; i += 1) await new Promise((r) => setTimeout(r, 50));
  report.moduleRan = Boolean(window.moduleRan);
  report.posted = await PlayerOne.message("hello from the page").then((b) => b.ok === true, (e) => "failed:" + e.message);
  if (window.parent !== window) window.parent.postMessage({ report }, "*");
  document.title = "report:" + JSON.stringify(report);
})();
</script></body></html>`;

/** The stand-in for the operator UI: the identity in its storage, the mount framed as the pane frames it. */
const UI_PAGE = `<!doctype html><html><head><title>ui</title></head><body>
<script>localStorage.setItem(${JSON.stringify(IDENTITY_KEY)}, ${JSON.stringify(FAKE_KEY)});</script>
<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="/__files__/${MOUNT_ID}/"></iframe>
<script>window.addEventListener("message", (e) => { if (e.data && e.data.report) document.title = "framed:" + JSON.stringify(e.data.report); });</script>
</body></html>`;

type Report = {
  origin: string;
  identity: string | null;
  parentIdentity: string | null;
  ownStorage: string | null;
  fetched: string;
  moduleRan: boolean;
  posted: boolean | string;
};

let server: Server;
let port = 0;
let root = "";

beforeAll(async () => {
  setContentHostHandler(serveFileHttpHandler);
  server = createServer((req, res) => {
    if (isContentHostRequest(req)) {
      void answerContentHostRequest(req, res);
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname.startsWith("/__files__/")) {
      void serveFileHttpHandler(req, res);
      return;
    }
    if (pathname === "/ui") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(UI_PAGE);
      return;
    }
    res.writeHead(404);
    res.end();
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
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `http://127.0.0.1:${port}`);
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-site-origin-chromium-")));
  const stateDir = path.join(root, "state");
  const site = path.join(root, "workspace", "site");
  await fs.mkdir(path.join(site, "data"), { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(path.join(site, "index.html"), HOSTED_PAGE, "utf-8");
  await fs.writeFile(path.join(site, "app.js"), "window.moduleRan = true;", "utf-8");
  await fs.writeFile(path.join(site, "data", "items.json"), "[1,2]", "utf-8");
  workspaceGet.mockResolvedValue({ id: "ws-1", localPath: path.join(root, "workspace") });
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
  await fs.writeFile(path.join(stateDir, "site-mounts.json"), JSON.stringify(registry), "utf-8");
  initHostSite(stateDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  __resetHostSiteStateForTests();
  await fs.rm(root, { recursive: true, force: true });
});

async function withBrowser(
  run: (open: (url: string, prefix: string) => Promise<{ report: Report; at: string }>) => Promise<void>,
) {
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    chromiumSandbox: false,
    // The content host is a second name for the same test server, so it is another origin and another site.
    args: [`--host-resolver-rules=MAP ${CONTENT_NAME} 127.0.0.1`],
  });
  try {
    const context = await browser.newContext();
    const open = async (url: string, prefix: string) => {
      const page = await context.newPage();
      await page.goto(url);
      await page.waitForFunction((p) => document.title.startsWith(p), prefix, { timeout: 15_000 });
      const title = await page.title();
      const at = page.url();
      await page.close();
      return { report: JSON.parse(title.slice(prefix.length)) as Report, at };
    };
    await run(open);
  } finally {
    await browser.close();
  }
}

const withChromium = executablePath ? describe : describe.skip;

withChromium(
  `a hosted page and the operator's identity, in Chromium (${executablePath ? "found" : "skipped: no Chromium on this host"})`,
  () => {
    it("with a content address: the page lands on its own origin, framed or in its own tab, and never sees the identity", async () => {
      const content = `http://${CONTENT_NAME}:${port}`;
      vi.stubEnv(CONTENT_URL_ENV_NAME, content);
      await withBrowser(async (open) => {
        const framed = await open(`http://127.0.0.1:${port}/ui`, "framed:");
        expect(framed.report.origin).toBe(content);
        expect(framed.report.identity).toBeNull();
        expect(framed.report.parentIdentity).toBe("threw:SecurityError");
        // On its own origin the page keeps its storage, fetches, modules and posts.
        expect(framed.report.ownStorage).toBe("1");
        expect(framed.report.fetched).toBe("[1,2]");
        expect(framed.report.moduleRan).toBe(true);
        expect(framed.report.posted).toBe(true);

        // The old address on the UI's host, opened in a tab of its own: sent to the content host.
        const alone = await open(`http://127.0.0.1:${port}/__files__/${MOUNT_ID}/`, "report:");
        expect(alone.at).toBe(`${content}/__files__/${MOUNT_ID}/`);
        expect(alone.report.origin).toBe(content);
        expect(alone.report.identity).toBeNull();
      });
      expect(loopbackRuns.map((run) => run.message)).toEqual(["hello from the page", "hello from the page"]);
    }, 60_000);

    it("with no content address: the page runs with an opaque origin, framed or in its own tab, and never sees the identity", async () => {
      await withBrowser(async (open) => {
        const framed = await open(`http://127.0.0.1:${port}/ui`, "framed:");
        expect(framed.report.origin).toBe("null");
        expect(framed.report.identity).toBe("threw:SecurityError");
        expect(framed.report.parentIdentity).toBe("threw:SecurityError");
        expect(framed.report.ownStorage).toBe("threw:SecurityError");
        // What a sandboxed page keeps: its fetches, its modules and its posts.
        expect(framed.report.fetched).toBe("[1,2]");
        expect(framed.report.moduleRan).toBe(true);
        expect(framed.report.posted).toBe(true);

        const alone = await open(`http://127.0.0.1:${port}/__files__/${MOUNT_ID}/`, "report:");
        expect(alone.at).toBe(`http://127.0.0.1:${port}/__files__/${MOUNT_ID}/`);
        expect(alone.report.origin).toBe("null");
        expect(alone.report.identity).toBe("threw:SecurityError");
      });
      expect(loopbackRuns).toHaveLength(2);
    }, 60_000);
  },
);
