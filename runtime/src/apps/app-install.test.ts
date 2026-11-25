import { describe, expect, it, vi } from "vitest";
import { appIconSvg, appWindowScope, buildAppWebManifest, createAppInstallHttpHandler } from "./app-install.js";
import type { AppManifest } from "./types.js";

/**
 * An Arc app installed as an app of its own (A-1124-17): its manifest and icon, served without the bearer token, for
 * Arc's own apps by a name the catalogue passes, with the app's own words never spliced into either.
 */

const LIVE: AppManifest = {
  name: "arc-live",
  title: "Live arc",
  description: "An arc as it runs.",
  places: ["page", "panel", "window"],
};

type Sent = { status: number; headers: Record<string, string>; body: string };

async function get(path: string, apps: Record<string, AppManifest> = { "arc-live": LIVE }, method = "GET") {
  const readApp = vi.fn(async (name: string) => apps[name] ?? null);
  const handler = createAppInstallHttpHandler(readApp);
  const sent: Sent = { status: 0, headers: {}, body: "" };
  const res = {
    writeHead: (status: number, headers: Record<string, string>) => {
      sent.status = status;
      sent.headers = headers;
    },
    end: (body: string) => {
      sent.body = body;
    },
  };
  const handled = await handler({ url: path, method }, res as never);
  return { handled, sent, readApp };
}

describe("an Arc app's web manifest", () => {
  it("installs the app as itself, scoped to its own window, with a slash so no other app's window is in it", () => {
    const manifest = buildAppWebManifest(LIVE);
    expect(manifest).toMatchObject({
      id: "/apps/window/arc/arc-live/",
      name: "Live arc",
      short_name: "Live arc",
      description: "An arc as it runs.",
      start_url: "/apps/window/arc/arc-live/",
      scope: "/apps/window/arc/arc-live/",
      display: "standalone",
    });
    expect(appWindowScope("arc-live")).toBe("/apps/window/arc/arc-live/");
    expect(manifest.icons).toEqual([
      { src: "/__apps__/arc/arc-live/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ]);
  });

  it("carries the app's own title and description as text, through the JSON writer", async () => {
    const hostile = { ...LIVE, title: 'Live "arc"</script><b>', description: 'x", "scope": "/", "y": " ' };
    const { sent } = await get("/__apps__/arc/arc-live/manifest.webmanifest", { "arc-live": hostile });
    const parsed = JSON.parse(sent.body) as Record<string, unknown>;
    expect(parsed.name).toBe(hostile.title);
    expect(parsed.description).toBe(hostile.description);
    expect(parsed.scope).toBe("/apps/window/arc/arc-live/");
    expect(Object.keys(parsed).toSorted()).toEqual(
      [
        "background_color",
        "description",
        "display",
        "icons",
        "id",
        "name",
        "scope",
        "short_name",
        "start_url",
        "theme_color",
      ].toSorted(),
    );
  });

  it("draws the icon's letter through the XML escaper", () => {
    expect(appIconSvg("<script>")).toContain(">&lt;</text>");
    expect(appIconSvg("&co")).toContain(">&amp;</text>");
    expect(appIconSvg("live arc")).toContain(">L</text>");
    expect(appIconSvg("   ")).toContain(">A</text>");
  });
});

describe("the install route", () => {
  it("serves an Arc app's manifest and icon, as a manifest and an image the browser can load before sign-in", async () => {
    const manifest = await get("/__apps__/arc/arc-live/manifest.webmanifest");
    expect(manifest.handled).toBe(true);
    expect(manifest.sent.status).toBe(200);
    expect(manifest.sent.headers["Content-Type"]).toBe("application/manifest+json; charset=utf-8");
    expect(manifest.sent.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(JSON.parse(manifest.sent.body)).toMatchObject({ name: "Live arc" });
    const icon = await get("/__apps__/arc/arc-live/icon.svg");
    expect(icon.sent.status).toBe(200);
    expect(icon.sent.headers["Content-Type"]).toBe("image/svg+xml");
    expect(icon.sent.headers["Content-Security-Policy"]).toContain("default-src 'none'");
    expect(icon.sent.body.startsWith("<svg")).toBe(true);
    const head = await get("/__apps__/arc/arc-live/manifest.webmanifest", undefined, "HEAD");
    expect([head.sent.status, head.sent.body]).toEqual([200, ""]);
  });

  it("leaves every other path to the routes after it", async () => {
    expect((await get("/__branding__/manifest.webmanifest")).handled).toBe(false);
    expect((await get("/apps/window/arc/arc-live/")).handled).toBe(false);
    expect((await get("/__appsx/arc/arc-live/manifest.webmanifest")).handled).toBe(false);
  });

  it("answers 404, and never asks the catalogue, for a name the catalogue's own check refuses or a file it does not serve", async () => {
    for (const path of [
      "/__apps__/arc/Arc-Live/manifest.webmanifest",
      "/__apps__/arc/../manifest.webmanifest",
      "/__apps__/arc/%2e%2e/manifest.webmanifest",
      "/__apps__/arc/a%2Fb/manifest.webmanifest",
      "/__apps__/arc/arc-live/../../x/manifest.webmanifest",
      "/__apps__/arc/arc-live/index.html",
      "/__apps__/arc/arc-live/app.json",
      "/__apps__/arc/arc-live/",
      "/__apps__/arc/arc-live",
      "/__apps__/arc/",
      "/__apps__/project/p1/arc-live/manifest.webmanifest",
      "/__apps__",
      "/__apps__/",
    ]) {
      const { handled, sent, readApp } = await get(path);
      expect([path, handled, sent.status]).toEqual([path, true, 404]);
      expect([path, readApp.mock.calls.length]).toEqual([path, 0]);
    }
  });

  it("answers 404 for an app the catalogue does not read, or that reads under another name", async () => {
    expect((await get("/__apps__/arc/nope/manifest.webmanifest")).sent.status).toBe(404);
    expect(
      (await get("/__apps__/arc/arc-live/manifest.webmanifest", { "arc-live": { ...LIVE, name: "other" } })).sent
        .status,
    ).toBe(404);
    const throwing = createAppInstallHttpHandler(async () => {
      throw new Error("the catalogue could not be read");
    });
    const sent: Sent = { status: 0, headers: {}, body: "" };
    await throwing({ url: "/__apps__/arc/arc-live/icon.svg", method: "GET" }, {
      writeHead: (status: number) => (sent.status = status),
      end: () => {},
    } as never);
    expect(sent.status).toBe(404);
  });

  it("refuses anything but reading", async () => {
    const { sent } = await get("/__apps__/arc/arc-live/manifest.webmanifest", undefined, "POST");
    expect(sent.status).toBe(405);
    expect(sent.headers.Allow).toBe("GET, HEAD");
  });
});
