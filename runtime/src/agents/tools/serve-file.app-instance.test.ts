import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An Arc app instance through the real file route, with a content address set: it is answered where it is asked,
 * on the UI's own host, and never sent to the content host. There `frame-ancestors 'self'` would name the content host
 * and the UI page could not frame it; on the UI's host it names the UI, and the document is opaque either way.
 */

const fixture = vi.hoisted(() => ({ arc: "" }));

vi.mock("../../apps/folders.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../apps/folders.js")>();
  const roots = { arcDir: () => fixture.arc, projectWorkspace: async () => null };
  return {
    ...actual,
    resolveArcAppsDir: () => fixture.arc,
    resolveAppDir: (ref: Parameters<typeof actual.resolveAppDir>[0]) => actual.resolveAppDir(ref, roots),
  };
});

const { getAppCredentialStore } = await import("../../apps/app-credential.js");
const { APP_CONTENT_SECURITY_POLICY } = await import("../../apps/app-csp.js");
const { CONTENT_URL_ENV_NAME } = await import("../../gateway/content-origin.js");
const { serveFileHttpHandler } = await import("./serve-file.js");

const UI_HOST = "tenant.example";
const CONTENT_HOST = "pages.example";

let base = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "serve-file-app-instance-")));
  fixture.arc = path.join(base, "arc-apps");
  const app = path.join(fixture.arc, "arc-live");
  mkdirSync(app, { recursive: true });
  writeFileSync(
    path.join(app, "app.json"),
    JSON.stringify({ name: "arc-live", title: "Live arc", description: "The arc, live.", places: ["page"] }),
  );
  writeFileSync(path.join(app, "index.html"), "<html><head></head><body>live</body></html>");
  writeFileSync(path.join(fixture.arc, "sdk.js"), "window.PlayerOne = {};");
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `https://${UI_HOST}`);
  vi.stubEnv(CONTENT_URL_ENV_NAME, `https://${CONTENT_HOST}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

async function ask(host: string, url: string) {
  let status = 0;
  let headers: Record<string, string | number> = {};
  let body = "";
  const res = {
    writeHead: (code: number, given: Record<string, string | number> = {}) => {
      status = code;
      headers = given;
    },
    end: (chunk?: string | Buffer) => {
      body = chunk === undefined ? "" : chunk.toString();
    },
  };
  await serveFileHttpHandler({ url, method: "GET", headers: { host } }, res);
  return { status, headers, body };
}

describe("an Arc app instance with a content address set", () => {
  it("is answered on the UI's own host with the app policy, never redirected to the content host", async () => {
    const { instanceId } = getAppCredentialStore().mint({
      ref: { source: "arc", name: "arc-live" },
      title: "Live arc",
    });
    for (const host of [UI_HOST, CONTENT_HOST]) {
      const page = await ask(host, `/__files__/${instanceId}/`);
      expect(page.status, host).toBe(200);
      expect(page.headers.Location, host).toBeUndefined();
      expect(page.headers["Content-Security-Policy"], host).toBe(APP_CONTENT_SECURITY_POLICY);
      expect(page.body, host).toContain(`<meta name="player-one-app-instance" content="${instanceId}">`);
      const sdk = await ask(host, `/__files__/${instanceId}/__sdk.js`);
      expect(sdk.status, host).toBe(200);
      expect(sdk.body, host).toBe("window.PlayerOne = {};");
    }
  });

  it("answers an instance that is not live 404 on either host, not a redirect", async () => {
    for (const host of [UI_HOST, CONTENT_HOST]) {
      const answer = await ask(host, `/__files__/app_${"0".repeat(32)}/`);
      expect(answer.status, host).toBe(404);
      expect(answer.headers.Location, host).toBeUndefined();
    }
  });
});
