import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SIDEKICK_EXTENSION_ORIGINS } from "../infra/sidekick-extension-ids.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "./control-ui-contract.js";
import { handleControlUiAvatarRequest, handleControlUiHttpRequest } from "./control-ui.js";
import { makeMockHttpResponse } from "./test-http-response.js";

describe("handleControlUiHttpRequest", () => {
  async function withControlUiRoot<T>(params: { indexHtml?: string; fn: (tmp: string) => Promise<T> }) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-"));
    try {
      await fs.writeFile(path.join(tmp, "index.html"), params.indexHtml ?? "<html></html>\n");
      return await params.fn(tmp);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  function parseBootstrapPayload(end: ReturnType<typeof makeMockHttpResponse>["end"]) {
    return JSON.parse(String(end.mock.calls[0]?.[0] ?? "")) as {
      basePath: string;
      assistantName: string;
      assistantAvatar: string;
      assistantAgentId: string;
    };
  }

  function expectNotFoundResponse(params: {
    handled: boolean;
    res: ReturnType<typeof makeMockHttpResponse>["res"];
    end: ReturnType<typeof makeMockHttpResponse>["end"];
  }) {
    expect(params.handled).toBe(true);
    expect(params.res.statusCode).toBe(404);
    expect(params.end).toHaveBeenCalledWith("Not Found");
  }

  function runControlUiRequest(params: {
    url: string;
    method: "GET" | "HEAD" | "POST";
    rootPath: string;
    basePath?: string;
  }) {
    const { res, end } = makeMockHttpResponse();
    const handled = handleControlUiHttpRequest({ url: params.url, method: params.method } as IncomingMessage, res, {
      ...(params.basePath ? { basePath: params.basePath } : {}),
      root: { kind: "resolved", path: params.rootPath },
    });
    return { res, end, handled };
  }

  // The unpacked build's, which is the one this case configures a second time
  // on purpose. The whole list is imported rather than spelled out, so adding
  // an id to `infra/sidekick-extension-ids.ts` cannot leave this stale -- which is
  // exactly what happened when the store's id landed (2026-09-20).
  const SIDEKICK_EXTENSION_ORIGIN = "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb";

  /** The headers one request produced, with the CSP the browser would obey
   *  (the index.html branch sets it a second time, with the script hashes). */
  function requestHeaders(params: { url: string; rootPath: string; frameAncestors?: string[] }) {
    const { res, setHeader } = makeMockHttpResponse();
    const handled = handleControlUiHttpRequest({ url: params.url, method: "GET" } as IncomingMessage, res, {
      root: { kind: "resolved", path: params.rootPath },
      ...(params.frameAncestors ? { config: { ui: { frameAncestors: params.frameAncestors } } as never } : {}),
    });
    const cspCalls = setHeader.mock.calls.filter((call) => call[0] === "Content-Security-Policy");
    return {
      handled,
      csp: String(cspCalls[cspCalls.length - 1]?.[1] ?? ""),
      frameOptions: setHeader.mock.calls.filter((call) => call[0] === "X-Frame-Options"),
    };
  }

  async function runAvatarRequest(params: {
    url: string;
    method: "GET" | "HEAD";
    resolveAvatar: Parameters<typeof handleControlUiAvatarRequest>[2]["resolveAvatar"];
    basePath?: string;
  }) {
    const { res, end } = makeMockHttpResponse();
    const serveLocalAvatar = vi.fn(async () => {});
    const handled = await handleControlUiAvatarRequest(
      { url: params.url, method: params.method } as IncomingMessage,
      res,
      {
        ...(params.basePath ? { basePath: params.basePath } : {}),
        resolveAvatar: params.resolveAvatar,
        serveLocalAvatar,
      },
    );
    return { res, end, handled, serveLocalAvatar };
  }

  async function writeAssetFile(rootPath: string, filename: string, contents: string) {
    const assetsDir = path.join(rootPath, "assets");
    await fs.mkdir(assetsDir, { recursive: true });
    const filePath = path.join(assetsDir, filename);
    await fs.writeFile(filePath, contents);
    return { assetsDir, filePath };
  }

  async function createHardlinkedAssetFile(rootPath: string) {
    const { filePath } = await writeAssetFile(rootPath, "app.js", "console.log('hi');");
    const hardlinkPath = path.join(path.dirname(filePath), "app.hl.js");
    await fs.link(filePath, hardlinkPath);
    return hardlinkPath;
  }

  async function withBasePathRootFixture<T>(params: {
    siblingDir: string;
    fn: (paths: { root: string; sibling: string }) => Promise<T>;
  }) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-root-"));
    try {
      const root = path.join(tmp, "ui");
      const sibling = path.join(tmp, params.siblingDir);
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(sibling, { recursive: true });
      await fs.writeFile(path.join(root, "index.html"), "<html>ok</html>\n");
      return await params.fn({ root, sibling });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  it("sets security headers for Control UI responses", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const { res, setHeader } = makeMockHttpResponse();
        const handled = handleControlUiHttpRequest({ url: "/", method: "GET" } as IncomingMessage, res, {
          root: { kind: "resolved", path: tmp },
        });
        expect(handled).toBe(true);
        expect(setHeader).toHaveBeenCalledWith("X-Frame-Options", "DENY");
        const csp = setHeader.mock.calls.find((call) => call[0] === "Content-Security-Policy")?.[1];
        expect(typeof csp).toBe("string");
        expect(String(csp)).toContain("frame-ancestors 'none'");
        expect(String(csp)).toContain("script-src 'self'");
        expect(String(csp)).not.toContain("script-src 'self' 'unsafe-inline'");
      },
    });
  });

  describe("the Sidekick presentations' frame ancestors", () => {
    // The Sidekick extensions may frame the Sidekick presentation routes on every
    // instance, with no configuration; ui.frameAncestors adds to that; and
    // everything else keeps frame-ancestors 'none' whatever is configured
    // (private-repo/1p/plans/sidekick/sections/30-extension.md).
    const inlineHtml = "<html><head><script>var x=1;</script></head><body></body></html>\n";
    const ADDED_ORIGIN = "https://sidekick.example.com";

    it("lists the Sidekick extension on the Sidekick routes with nothing configured", async () => {
      await withControlUiRoot({
        indexHtml: inlineHtml,
        fn: async (tmp) => {
          for (const url of [
            "/chat/agent/main/aa/1f2e?presentation=compact&surface=sidekick-browser",
            "/sidekick?presentation=sidebar&surface=sidekick-browser",
            "/sidekick/main/abc?presentation=sidebar",
            "/sidekick/view?presentation=viewer",
          ]) {
            const { handled, csp, frameOptions } = requestHeaders({ url, rootPath: tmp });
            expect(handled, url).toBe(true);
            expect(csp, url).toContain(`frame-ancestors ${SIDEKICK_EXTENSION_ORIGIN}`);
            expect(csp, url).not.toContain("frame-ancestors 'none'");
            // The hashed branch keeps its script pinning while framing is open.
            expect(csp, url).toMatch(/script-src 'self' 'sha256-/u);
            // X-Frame-Options has no origin-list form, so it is not sent here.
            expect(frameOptions, url).toEqual([]);
          }
        },
      });
    });

    it("adds a configured origin beside the extension, once", async () => {
      await withControlUiRoot({
        indexHtml: inlineHtml,
        fn: async (tmp) => {
          const { csp } = requestHeaders({
            url: "/sidekick?presentation=sidebar",
            rootPath: tmp,
            frameAncestors: [ADDED_ORIGIN, SIDEKICK_EXTENSION_ORIGIN],
          });
          // Our own extension origins come first, in the order the one array
          // names them, and the configured one follows. There is more than one
          // of ours since the Chrome Web Store issued its own id beside the
          // unpacked build's, so this asserts the SHAPE rather than counting
          // them: every id in `sidekick-extension-ids.ts`, then the addition.
          expect(csp).toContain(`frame-ancestors ${SIDEKICK_EXTENSION_ORIGINS.join(" ")} ${ADDED_ORIGIN}`);
          // The point of the case: an origin that is already ours is not
          // repeated because somebody also configured it.
          expect(csp.split(SIDEKICK_EXTENSION_ORIGIN).length - 1, "listed once, not twice").toBe(1);
        },
      });
    });

    it("keeps 'none' everywhere but the Sidekick routes, whatever is configured", async () => {
      await withControlUiRoot({
        indexHtml: inlineHtml,
        fn: async (tmp) => {
          for (const url of [
            "/",
            "/chat/main",
            "/admin/gateway?presentation=compact",
            "/chat/main?presentation=sidebar",
          ]) {
            const { csp, frameOptions } = requestHeaders({
              url,
              rootPath: tmp,
              frameAncestors: [ADDED_ORIGIN],
            });
            expect(csp, url).toContain("frame-ancestors 'none'");
            expect(csp, url).not.toContain(SIDEKICK_EXTENSION_ORIGIN);
            expect(csp, url).not.toContain(ADDED_ORIGIN);
            expect(frameOptions, url).toEqual([["X-Frame-Options", "DENY"]]);
          }
        },
      });
    });
  });

  it("includes CSP hash for inline scripts in index.html", async () => {
    const scriptContent = "(function(){ var x = 1; })();";
    const html = `<html><head><script>${scriptContent}</script></head><body></body></html>\n`;
    const expectedHash = createHash("sha256").update(scriptContent, "utf8").digest("base64");
    await withControlUiRoot({
      indexHtml: html,
      fn: async (tmp) => {
        const { res, setHeader } = makeMockHttpResponse();
        handleControlUiHttpRequest({ url: "/", method: "GET" } as IncomingMessage, res, {
          root: { kind: "resolved", path: tmp },
        });
        const cspCalls = setHeader.mock.calls.filter((call) => call[0] === "Content-Security-Policy");
        const lastCsp = String(cspCalls[cspCalls.length - 1]?.[1] ?? "");
        expect(lastCsp).toContain(`'sha256-${expectedHash}'`);
        expect(lastCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      },
    });
  });

  it("does not inject inline scripts into index.html", async () => {
    const html = "<html><head></head><body>Hello</body></html>\n";
    await withControlUiRoot({
      indexHtml: html,
      fn: async (tmp) => {
        const { res, end } = makeMockHttpResponse();
        const handled = handleControlUiHttpRequest({ url: "/", method: "GET" } as IncomingMessage, res, {
          root: { kind: "resolved", path: tmp },
          config: {
            agents: { defaults: { workspace: tmp } },
            ui: { assistant: { name: "</script><script>alert(1)//", avatar: "evil.png" } },
          },
        });
        expect(handled).toBe(true);
        expect(end).toHaveBeenCalledWith(html);
      },
    });
  });

  it("serves bootstrap config JSON", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const { res, end } = makeMockHttpResponse();
        const handled = handleControlUiHttpRequest(
          { url: CONTROL_UI_BOOTSTRAP_CONFIG_PATH, method: "GET" } as IncomingMessage,
          res,
          {
            root: { kind: "resolved", path: tmp },
            config: {
              agents: { defaults: { workspace: tmp } },
              ui: { assistant: { name: "</script><script>alert(1)//", avatar: "</script>.png" } },
            },
          },
        );
        expect(handled).toBe(true);
        const parsed = parseBootstrapPayload(end);
        expect(parsed.basePath).toBe("");
        expect(parsed.assistantName).toBe("</script><script>alert(1)//");
        expect(parsed.assistantAvatar).toBe("/avatar/main");
        expect(parsed.assistantAgentId).toBe("main");
      },
    });
  });

  it("serves bootstrap config JSON under basePath", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const { res, end } = makeMockHttpResponse();
        const handled = handleControlUiHttpRequest(
          { url: `/player-one${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`, method: "GET" } as IncomingMessage,
          res,
          {
            basePath: "/player-one",
            root: { kind: "resolved", path: tmp },
            config: {
              agents: { defaults: { workspace: tmp } },
              ui: { assistant: { name: "Ops", avatar: "ops.png" } },
            },
          },
        );
        expect(handled).toBe(true);
        const parsed = parseBootstrapPayload(end);
        expect(parsed.basePath).toBe("/player-one");
        expect(parsed.assistantName).toBe("Ops");
        expect(parsed.assistantAvatar).toBe("/player-one/avatar/main");
        expect(parsed.assistantAgentId).toBe("main");
      },
    });
  });

  it("hands a local avatar to the guard every unauthenticated picture route uses, and reads and sends no file itself", async () => {
    // The route is read without sign-in. It used to open the kept file and send it as it was, which became the
    // full-size picture; now it decides what the request is and the guard answers (`serveA2aSharedAvatar`, `outside`).
    const { res, end, handled, serveLocalAvatar } = await runAvatarRequest({
      url: "/avatar/main",
      method: "GET",
      // A path that is not there: nothing may be read from it.
      resolveAvatar: () => ({ kind: "local", filePath: "/nowhere/main.webp" }),
    });

    expect(handled).toBe(true);
    expect(serveLocalAvatar).toHaveBeenCalledTimes(1);
    expect(serveLocalAvatar).toHaveBeenCalledWith(expect.objectContaining({ url: "/avatar/main" }), res, "main");
    expect(end).not.toHaveBeenCalled();
  });

  it("hands over only an agent id it has checked: traversal and encoded separators never reach the guard", async () => {
    const resolveAvatar = () => ({ kind: "local" as const, filePath: "/nowhere/main.webp" });
    // The URL parser resolves a dot segment first, so these are no longer this route's.
    for (const url of ["/avatar/../1p.json", "/avatar/%2e%2e"]) {
      const { end, handled, serveLocalAvatar } = await runAvatarRequest({ url, method: "GET", resolveAvatar });

      expect(handled, url).toBe(false);
      expect(end, url).not.toHaveBeenCalled();
      expect(serveLocalAvatar, url).not.toHaveBeenCalled();
    }
    // These are, and are refused as ids.
    for (const url of ["/avatar/a/b", "/avatar/", "/avatar/main%2f..%2f1p", "/avatar/ma%20in", "/avatar/.hidden"]) {
      const { res, end, handled, serveLocalAvatar } = await runAvatarRequest({ url, method: "GET", resolveAvatar });

      expectNotFoundResponse({ handled, res, end });
      expect(serveLocalAvatar, url).not.toHaveBeenCalled();
    }
  });

  it("answers no picture itself, and never calls the guard for one", async () => {
    const { res, end, handled, serveLocalAvatar } = await runAvatarRequest({
      url: "/avatar/main",
      method: "GET",
      resolveAvatar: () => ({ kind: "none", reason: "no_picture" }),
    });

    expectNotFoundResponse({ handled, res, end });
    expect(serveLocalAvatar).not.toHaveBeenCalled();
  });

  it("rejects symlinked assets that resolve outside control-ui root", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const assetsDir = path.join(tmp, "assets");
        const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-outside-"));
        try {
          const outsideFile = path.join(outsideDir, "secret.txt");
          await fs.mkdir(assetsDir, { recursive: true });
          await fs.writeFile(outsideFile, "outside-secret\n");
          await fs.symlink(outsideFile, path.join(assetsDir, "leak.txt"));

          const { res, end } = makeMockHttpResponse();
          const handled = handleControlUiHttpRequest(
            { url: "/assets/leak.txt", method: "GET" } as IncomingMessage,
            res,
            {
              root: { kind: "resolved", path: tmp },
            },
          );
          expectNotFoundResponse({ handled, res, end });
        } finally {
          await fs.rm(outsideDir, { recursive: true, force: true });
        }
      },
    });
  });

  it("allows symlinked assets that resolve inside control-ui root", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const { assetsDir, filePath } = await writeAssetFile(tmp, "actual.txt", "inside-ok\n");
        await fs.symlink(filePath, path.join(assetsDir, "linked.txt"));

        const { res, end, handled } = runControlUiRequest({
          url: "/assets/linked.txt",
          method: "GET",
          rootPath: tmp,
        });

        expect(handled).toBe(true);
        expect(res.statusCode).toBe(200);
        expect(String(end.mock.calls[0]?.[0] ?? "")).toBe("inside-ok\n");
      },
    });
  });

  it("serves HEAD for in-root assets without writing a body", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        await writeAssetFile(tmp, "actual.txt", "inside-ok\n");

        const { res, end, handled } = runControlUiRequest({
          url: "/assets/actual.txt",
          method: "HEAD",
          rootPath: tmp,
        });

        expect(handled).toBe(true);
        expect(res.statusCode).toBe(200);
        expect(end.mock.calls[0]?.length ?? -1).toBe(0);
      },
    });
  });

  it("rejects symlinked SPA fallback index.html outside control-ui root", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-index-outside-"));
        try {
          const outsideIndex = path.join(outsideDir, "index.html");
          await fs.writeFile(outsideIndex, "<html>outside</html>\n");
          await fs.rm(path.join(tmp, "index.html"));
          await fs.symlink(outsideIndex, path.join(tmp, "index.html"));

          const { res, end, handled } = runControlUiRequest({
            url: "/app/route",
            method: "GET",
            rootPath: tmp,
          });
          expectNotFoundResponse({ handled, res, end });
        } finally {
          await fs.rm(outsideDir, { recursive: true, force: true });
        }
      },
    });
  });

  it("rejects hardlinked index.html for non-package control-ui roots", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-index-hardlink-"));
        try {
          const outsideIndex = path.join(outsideDir, "index.html");
          await fs.writeFile(outsideIndex, "<html>outside-hardlink</html>\n");
          await fs.rm(path.join(tmp, "index.html"));
          await fs.link(outsideIndex, path.join(tmp, "index.html"));

          const { res, end, handled } = runControlUiRequest({
            url: "/",
            method: "GET",
            rootPath: tmp,
          });
          expectNotFoundResponse({ handled, res, end });
        } finally {
          await fs.rm(outsideDir, { recursive: true, force: true });
        }
      },
    });
  });

  it("rejects hardlinked asset files for custom/resolved roots (security boundary)", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        await createHardlinkedAssetFile(tmp);

        const { res, end, handled } = runControlUiRequest({
          url: "/assets/app.hl.js",
          method: "GET",
          rootPath: tmp,
        });

        expect(handled).toBe(true);
        expect(res.statusCode).toBe(404);
        expect(end).toHaveBeenCalledWith("Not Found");
      },
    });
  });

  it("does not handle POST to root-mounted paths (plugin webhook passthrough)", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        for (const webhookPath of ["/bluebubbles-webhook", "/custom-webhook", "/callback"]) {
          const { res } = makeMockHttpResponse();
          const handled = handleControlUiHttpRequest({ url: webhookPath, method: "POST" } as IncomingMessage, res, {
            root: { kind: "resolved", path: tmp },
          });
          expect(handled, `POST to ${webhookPath} should pass through to plugin handlers`).toBe(false);
        }
      },
    });
  });

  it("does not handle POST to paths outside basePath", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const { res } = makeMockHttpResponse();
        const handled = handleControlUiHttpRequest(
          { url: "/bluebubbles-webhook", method: "POST" } as IncomingMessage,
          res,
          { basePath: "/player-one", root: { kind: "resolved", path: tmp } },
        );
        expect(handled).toBe(false);
      },
    });
  });

  it("does not handle /api paths when basePath is empty", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        for (const apiPath of ["/api", "/api/sessions", "/api/channels/nostr"]) {
          const { handled } = runControlUiRequest({
            url: apiPath,
            method: "GET",
            rootPath: tmp,
          });
          expect(handled, `expected ${apiPath} to not be handled`).toBe(false);
        }
      },
    });
  });

  it("does not handle /plugins paths when basePath is empty", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        for (const pluginPath of ["/plugins", "/plugins/diffs/view/abc/def"]) {
          const { handled } = runControlUiRequest({
            url: pluginPath,
            method: "GET",
            rootPath: tmp,
          });
          expect(handled, `expected ${pluginPath} to not be handled`).toBe(false);
        }
      },
    });
  });

  it("falls through POST requests when basePath is empty", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const { handled, end } = runControlUiRequest({
          url: "/webhook/bluebubbles",
          method: "POST",
          rootPath: tmp,
        });
        expect(handled).toBe(false);
        expect(end).not.toHaveBeenCalled();
      },
    });
  });

  it("falls through POST requests under configured basePath (plugin webhook passthrough)", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        for (const route of ["/player-one", "/player-one/", "/player-one/some-page"]) {
          const { handled, end } = runControlUiRequest({
            url: route,
            method: "POST",
            rootPath: tmp,
            basePath: "/player-one",
          });
          expect(handled, `POST to ${route} should pass through to plugin handlers`).toBe(false);
          expect(end, `POST to ${route} should not write a response`).not.toHaveBeenCalled();
        }
      },
    });
  });

  it("rejects absolute-path escape attempts under basePath routes", async () => {
    await withBasePathRootFixture({
      siblingDir: "ui-secrets",
      fn: async ({ root, sibling }) => {
        const secretPath = path.join(sibling, "secret.txt");
        await fs.writeFile(secretPath, "sensitive-data");

        const secretPathUrl = secretPath.split(path.sep).join("/");
        const absolutePathUrl = secretPathUrl.startsWith("/") ? secretPathUrl : `/${secretPathUrl}`;
        const { res, end, handled } = runControlUiRequest({
          url: `/player-one/${absolutePathUrl}`,
          method: "GET",
          rootPath: root,
          basePath: "/player-one",
        });
        expectNotFoundResponse({ handled, res, end });
      },
    });
  });

  it("rejects symlink escape attempts under basePath routes", async () => {
    await withBasePathRootFixture({
      siblingDir: "outside",
      fn: async ({ root, sibling }) => {
        await fs.mkdir(path.join(root, "assets"), { recursive: true });
        const secretPath = path.join(sibling, "secret.txt");
        await fs.writeFile(secretPath, "sensitive-data");

        const linkPath = path.join(root, "assets", "leak.txt");
        try {
          await fs.symlink(secretPath, linkPath, "file");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EPERM") {
            return;
          }
          throw error;
        }

        const { res, end, handled } = runControlUiRequest({
          url: "/player-one/assets/leak.txt",
          method: "GET",
          rootPath: root,
          basePath: "/player-one",
        });
        expectNotFoundResponse({ handled, res, end });
      },
    });
  });

  it("serves /connections/finish as a 200 UI page, not a 404", async () => {
    await withControlUiRoot({
      indexHtml: "<html><body>app-shell</body></html>\n",
      fn: async (tmp) => {
        const { res, end, handled } = runControlUiRequest({
          url: "/connections/finish?intent=abc",
          method: "GET",
          rootPath: tmp,
        });
        expect(handled).toBe(true);
        expect(res.statusCode).toBe(200);
        expect(String(end.mock.calls[0]?.[0] ?? "")).toContain("app-shell");
      },
    });
  });

  it("serves /manifest.webmanifest as application/manifest+json (T-1215)", async () => {
    await withControlUiRoot({
      fn: async (tmp) => {
        const body = JSON.stringify({ name: "Player One", short_name: "1p" });
        await fs.writeFile(path.join(tmp, "manifest.webmanifest"), body);
        const { res, setHeader, end } = makeMockHttpResponse();
        const handled = handleControlUiHttpRequest(
          { url: "/manifest.webmanifest", method: "GET" } as IncomingMessage,
          res,
          {
            root: { kind: "resolved", path: tmp },
          },
        );
        expect(handled).toBe(true);
        expect(res.statusCode).toBe(200);
        expect(setHeader).toHaveBeenCalledWith("Content-Type", "application/manifest+json");
        expect(Buffer.from(end.mock.calls[0]?.[0] as Buffer).toString("utf8")).toBe(body);
      },
    });
  });
});
