import { describe, expect, it } from "vitest";
import {
  ASSET_FILE_EXTENSIONS,
  classifyControlUiRequest,
  classifyUiMiss,
  DOWNLOAD_FILE_EXTENSIONS,
  isCompactPresentationRequest,
  isKnownUiRoutePath,
  KNOWN_UI_ROUTE_PREFIXES,
} from "./control-ui-routing.js";

describe("classifyControlUiRequest", () => {
  describe("root-mounted control ui", () => {
    it.each([
      {
        name: "serves the root entrypoint",
        pathname: "/",
        method: "GET",
        expected: { kind: "serve" as const },
      },
      {
        name: "serves other read-only SPA routes",
        pathname: "/chat",
        method: "HEAD",
        expected: { kind: "serve" as const },
      },
      {
        name: "keeps health probes outside the SPA catch-all",
        pathname: "/healthz",
        method: "GET",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "keeps readiness probes outside the SPA catch-all",
        pathname: "/ready",
        method: "HEAD",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "keeps plugin routes outside the SPA catch-all",
        pathname: "/plugins/webhook",
        method: "GET",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "keeps API routes outside the SPA catch-all",
        pathname: "/api/sessions",
        method: "GET",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "keeps the OAuth namespace outside the SPA catch-all",
        pathname: "/oauth",
        method: "HEAD",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "keeps OAuth callbacks outside the SPA catch-all",
        pathname: "/oauth/google-workspace/callback",
        method: "GET",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "does not reserve lookalike OAuth paths",
        pathname: "/oauth-settings",
        method: "GET",
        expected: { kind: "serve" as const },
      },
      {
        name: "returns not-found for legacy ui routes",
        pathname: "/ui/settings",
        method: "GET",
        expected: { kind: "not-found" as const },
      },
      {
        name: "falls through non-read requests",
        pathname: "/bluebubbles-webhook",
        method: "POST",
        expected: { kind: "not-control-ui" as const },
      },
    ])("$name", ({ pathname, method, expected }) => {
      expect(
        classifyControlUiRequest({
          basePath: "",
          pathname,
          search: "",
          method,
        }),
      ).toEqual(expected);
    });
  });

  describe("basePath-mounted control ui", () => {
    it.each([
      {
        name: "redirects the basePath entrypoint",
        pathname: "/player-one",
        search: "?foo=1",
        method: "GET",
        expected: { kind: "redirect" as const, location: "/player-one/?foo=1" },
      },
      {
        name: "serves nested read-only routes",
        pathname: "/player-one/chat",
        search: "",
        method: "HEAD",
        expected: { kind: "serve" as const },
      },
      {
        name: "falls through unmatched paths",
        pathname: "/elsewhere/chat",
        search: "",
        method: "GET",
        expected: { kind: "not-control-ui" as const },
      },
      {
        name: "falls through write requests to the basePath entrypoint",
        pathname: "/player-one",
        search: "",
        method: "POST",
        expected: { kind: "not-control-ui" as const },
      },
      ...["PUT", "DELETE", "PATCH", "OPTIONS"].map((method) => ({
        name: `falls through ${method} subroute requests`,
        pathname: "/player-one/webhook",
        search: "",
        method,
        expected: { kind: "not-control-ui" as const },
      })),
    ])("$name", ({ pathname, search, method, expected }) => {
      expect(
        classifyControlUiRequest({
          basePath: "/player-one",
          pathname,
          search,
          method,
        }),
      ).toEqual(expected);
    });
  });
});

describe("isCompactPresentationRequest", () => {
  // The gateway needs this before any script runs, to answer the document with
  // the right frame-ancestors; the web UI owns the same rule in
  // ui/src/lib/presentation.ts for what it renders.
  it.each([
    { name: "a blank agent chat", pathname: "/chat/main", search: "?presentation=compact", expected: true },
    {
      name: "an exact conversation",
      pathname: "/chat/agent/main/aa/1f2e",
      search: "?presentation=compact&surface=sidekick-desktop&os=Windows",
      expected: true,
    },
    { name: "the bare chat route", pathname: "/chat", search: "?presentation=compact", expected: true },
    { name: "a chat route without the flag", pathname: "/chat/main", search: "", expected: false },
    { name: "another presentation value", pathname: "/chat/main", search: "?presentation=full", expected: false },
    // The flag never strips the shell off a page that is not a chat, and never
    // opens frame-ancestors anywhere else.
    {
      name: "an admin page carrying the flag",
      pathname: "/admin/gateway",
      search: "?presentation=compact",
      expected: false,
    },
    { name: "the home route carrying the flag", pathname: "/", search: "?presentation=compact", expected: false },
    {
      name: "a path that merely starts with chat",
      pathname: "/chatter",
      search: "?presentation=compact",
      expected: false,
    },
    // The side panel's own page carries the sidebar flag, and only there.
    { name: "the panel on an agent", pathname: "/sidekick/main", search: "?presentation=sidebar", expected: true },
    {
      name: "the panel on a chat",
      pathname: "/sidekick/main/1f2e",
      search: "?presentation=sidebar&surface=sidekick-desktop&os=macOS",
      expected: true,
    },
    { name: "the bare panel route", pathname: "/sidekick", search: "?presentation=sidebar", expected: true },
    { name: "the panel route without the flag", pathname: "/sidekick/main", search: "", expected: false },
    {
      name: "the sidebar flag on a chat route",
      pathname: "/chat/main",
      search: "?presentation=sidebar",
      expected: false,
    },
    {
      name: "the compact flag on the panel route",
      pathname: "/sidekick/main",
      search: "?presentation=compact",
      expected: false,
    },
    {
      name: "a path that merely starts with sidekick",
      pathname: "/sidekickless",
      search: "?presentation=sidebar",
      expected: false,
    },
    // The viewer window's page carries the viewer flag, and only there.
    { name: "the viewer route", pathname: "/sidekick/view", search: "?presentation=viewer&kind=image", expected: true },
    {
      name: "the viewer flag on the panel route",
      pathname: "/sidekick/main",
      search: "?presentation=viewer",
      expected: false,
    },
    {
      name: "the sidebar flag on the viewer route",
      pathname: "/sidekick/view",
      search: "?presentation=sidebar",
      expected: true,
    },
    // An Easy Rider build, still installed, loads the panel and the viewer
    // under their old base, and is framed the same way (ruling 45).
    {
      name: "an old extension's panel",
      pathname: "/rider",
      search: "?presentation=sidebar&surface=rider-browser&app=Easy%20Rider%20extension",
      expected: true,
    },
    {
      name: "an old desktop app's panel on a chat",
      pathname: "/rider/main/1f2e",
      search: "?presentation=sidebar&surface=rider-desktop",
      expected: true,
    },
    { name: "an old app's viewer", pathname: "/rider/view", search: "?presentation=viewer&kind=image", expected: true },
    { name: "the old panel route without the flag", pathname: "/rider/main", search: "", expected: false },
    {
      name: "the compact flag on the old panel route",
      pathname: "/rider/main",
      search: "?presentation=compact",
      expected: false,
    },
    {
      name: "the viewer flag on the old panel route",
      pathname: "/rider/main",
      search: "?presentation=viewer",
      expected: false,
    },
    {
      name: "a path that merely starts with rider",
      pathname: "/riderless",
      search: "?presentation=sidebar",
      expected: false,
    },
    {
      name: "the viewer flag beside the old viewer",
      pathname: "/rider/viewer",
      search: "?presentation=viewer",
      expected: false,
    },
  ])("$name", ({ pathname, search, expected }) => {
    expect(isCompactPresentationRequest({ basePath: "", pathname, search })).toBe(expected);
  });

  it("reads the route under a mounted base path", () => {
    expect(
      isCompactPresentationRequest({
        basePath: "/player-one",
        pathname: "/player-one/chat/main",
        search: "?presentation=compact",
      }),
    ).toBe(true);
    expect(
      isCompactPresentationRequest({
        basePath: "/player-one",
        pathname: "/player-one/admin",
        search: "?presentation=compact",
      }),
    ).toBe(false);
  });
});

// #9: which page paths the web UI has a page under, and how a miss is
// answered. control-ui.ts and the UI image's nginx both answer from these.
describe("isKnownUiRoutePath", () => {
  it.each([
    "/",
    "",
    "/chat",
    "/chat/",
    "/chat/agent/main/aa/0f2c",
    "/admin/models/routing",
    "/project",
    "/rider/main",
    "/settings/models",
    "//chat/main",
    "/CHAT/main",
    "/%63hat/main",
    // An escaped slash splits the segment, as it does in nginx's $uri.
    "/admin%2Fx",
    "/%2Fchat/main",
  ])("knows %s", (uiPath) => {
    expect(isKnownUiRoutePath(uiPath)).toBe(true);
  });

  it.each([
    "/this-path-does-not-exist-xyz123",
    "/chatter",
    "/admins",
    "/v1/models",
    "/user/jane.doe",
    "/x/chat",
    "/%E0%A4%A",
    "/x%2Fchat",
  ])("does not know %s", (uiPath) => {
    expect(isKnownUiRoutePath(uiPath)).toBe(false);
  });

  it("knows every listed prefix, and only as a whole segment", () => {
    for (const prefix of KNOWN_UI_ROUTE_PREFIXES) {
      expect(isKnownUiRoutePath(prefix), prefix).toBe(true);
      expect(isKnownUiRoutePath(`${prefix}/deeper`), prefix).toBe(true);
      expect(isKnownUiRoutePath(`${prefix}-not`), prefix).toBe(false);
    }
  });

  it("knows an Arc app's page, /apps/arc/:name, so a reload there gets the app shell", () => {
    expect(isKnownUiRoutePath("/apps/arc/arc-live")).toBe(true);
    expect(isKnownUiRoutePath("/apps")).toBe(true);
    expect(isKnownUiRoutePath("/appsx")).toBe(false);
  });

  it("compares the first segment only, so a deeper miss under a real route is still a page", () => {
    // The documented limit: the app renders NotFound for these, with 200.
    expect(isKnownUiRoutePath("/admin/no-such-page")).toBe(true);
    expect(isKnownUiRoutePath("/workspaces/deleted-id/download")).toBe(true);
  });
});

describe("classifyUiMiss", () => {
  it.each([
    "/x.pdf",
    "/a/b/REPORT.PDF",
    "/archive.tar.gz",
    "/assets/index-abc.js",
    "/chat/assets/index-abc.js",
    "/chat/missing.css",
    "/admin/logo.PNG",
    "/clip.mp3",
    "/sheet.xlsx",
    "/files/jane%40clinic.md",
    // Escapes are decoded first, as nginx decodes $uri.
    "/chat/missing%2Ejs",
    "/foo%2Epdf",
    "/report%2Fx.pdf",
    "/..pdf",
  ])("answers %s as a missing file", (uiPath) => {
    expect(classifyUiMiss(uiPath)).toBe("missing-file");
  });

  it.each([
    "/",
    "/chat/main",
    "/agents/jane.doe",
    "/settings/v1.2",
    "/chat/foo.html",
    "/chat/report.pdf",
    "/chat/report.pdf/",
    "/chat/report%2Epdf",
    "/admin/export.csv",
    // A chat with a sender at a .md, .zip or .mov domain is a real chat.
    "/chat/agent/main/email/default/direct/jane%40clinic.md",
    "/chat/agent/main/email/default/direct/jane%40files.zip",
    "/chat/agent/main/email/default/direct/jane%40studio.mov",
    "/sidekick/main/key/agent/main/email/default/direct/jane%40clinic.md",
    "/rider/main/key/agent/main/email/default/direct/jane%40clinic.md",
    "/admin%2Fx",
  ])("answers %s as a page", (uiPath) => {
    expect(classifyUiMiss(uiPath)).toBe("page");
  });

  it.each([
    "/this-path-does-not-exist-xyz123",
    "/user/jane.doe",
    "/v1/models",
    "/foo.html",
    "/nope/",
    "/.env",
    "/x/.pdf",
    "/x%2F.pdf",
  ])("answers %s as an unknown route", (uiPath) => {
    expect(classifyUiMiss(uiPath)).toBe("unknown-route");
  });

  it("reads every asset extension as a file anywhere, and every download one only outside the routes", () => {
    for (const ext of ASSET_FILE_EXTENSIONS) {
      for (const uiPath of [`/x${ext}`, `/chat/x${ext}`, `/admin/X${ext.toUpperCase()}`]) {
        expect(classifyUiMiss(uiPath), uiPath).toBe("missing-file");
      }
    }
    for (const ext of DOWNLOAD_FILE_EXTENSIONS) {
      expect(classifyUiMiss(`/x${ext}`), ext).toBe("missing-file");
      expect(classifyUiMiss(`/downloads/X${ext.toUpperCase()}`), ext).toBe("missing-file");
      expect(classifyUiMiss(`/chat/x${ext}`), ext).toBe("page");
    }
  });

  it("keeps the two lists apart, and leaves .html to the app's router", () => {
    const assets: readonly string[] = ASSET_FILE_EXTENSIONS;
    for (const ext of DOWNLOAD_FILE_EXTENSIONS) {
      expect(assets, ext).not.toContain(ext);
    }
    for (const list of [ASSET_FILE_EXTENSIONS, DOWNLOAD_FILE_EXTENSIONS] as const) {
      expect(list).not.toContain(".html");
      expect(list).not.toContain(".htm");
    }
  });
});
