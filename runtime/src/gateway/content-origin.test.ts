/**
 * The content address (1p-dev/1p#61): which requests are on the content host,
 * how an agent-made page is delivered, and that the redirect only ever names
 * the content origin.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTENT_URL_ENV_NAME,
  HOSTED_DOCUMENT_SANDBOX_CSP,
  answerContentHostRequest,
  contentOriginLocation,
  hostedDeliveryFor,
  hostedDocumentPolicy,
  isContentHostRequest,
  mayRunAsPage,
  resetContentOriginWarningForTests,
  resolveContentOrigin,
  setContentHostHandler,
} from "./content-origin.js";

const CONTENT = "https://a1b2c3d4e5f6.us1.1p-ugc.link";
const env = (value: string | undefined, extra: Record<string, string> = {}) =>
  ({ ...(value === undefined ? {} : { [CONTENT_URL_ENV_NAME]: value }), ...extra }) as NodeJS.ProcessEnv;
const tenantPublic = () => "https://tenant.example";
const asked = (host: string | undefined) => ({ headers: host === undefined ? {} : { host } });

afterEach(() => {
  resetContentOriginWarningForTests();
  setContentHostHandler(undefined);
});

describe("the content address", () => {
  it("is the origin the environment names, without a trailing slash", () => {
    expect(resolveContentOrigin(env(`${CONTENT}/`), tenantPublic)).toBe(CONTENT);
    expect(resolveContentOrigin(env(" http://pages.test:18790 "), tenantPublic)).toBe("http://pages.test:18790");
  });

  it("is absent when unset, and when what is set is not a usable origin", () => {
    for (const value of [
      undefined,
      "",
      "   ",
      "pages.example",
      "ftp://pages.example",
      "https://user:pw@pages.example", // pii-ok -- fixture: credentials in a URL are refused
      "https://pages.example/__files__/",
      "https://pages.example?x=1",
      "http://0.0.0.0:18789",
      // Loopback: the operator socket's origin check admits a loopback page origin from a local client.
      "http://localhost:18789",
      "http://LOCALHOST.:18789",
      "http://127.0.0.1:18790",
      "http://127.1:18790",
      "http://[::1]:18789",
      "javascript:alert(1)",
    ]) {
      expect(resolveContentOrigin(env(value), tenantPublic), String(value)).toBeUndefined();
    }
  });

  it("is absent when it is the instance's own public address, where the UI is, whatever the spelling", () => {
    for (const publicUrl of [
      CONTENT,
      `${CONTENT}:443`,
      `${CONTENT.toUpperCase().replace("HTTPS", "https")}`,
      `${CONTENT}.`,
    ]) {
      expect(
        resolveContentOrigin(env(CONTENT), () => new URL(publicUrl).origin),
        publicUrl,
      ).toBeUndefined();
    }
    expect(resolveContentOrigin(env(CONTENT, { PLAYER_ONE_PUBLIC_URL: CONTENT }))).toBeUndefined();
    expect(resolveContentOrigin(env(CONTENT), () => "https://a1b2c3d4e5f6.us1.1p.dev")).toBe(CONTENT);
  });

  it("is absent on an instance that does not know its own public address, which could not tell the UI's host from it", () => {
    expect(resolveContentOrigin(env(CONTENT), () => undefined)).toBeUndefined();
  });
});

describe("a request on the content host", () => {
  it("is known by its Host header, a spelled-out default port and a trailing dot aside", () => {
    for (const host of [
      "a1b2c3d4e5f6.us1.1p-ugc.link",
      "A1B2C3D4E5F6.US1.1P-UGC.LINK",
      "a1b2c3d4e5f6.us1.1p-ugc.link:443",
      "a1b2c3d4e5f6.us1.1p-ugc.link.",
    ]) {
      expect(isContentHostRequest(asked(host), CONTENT), host).toBe(true);
    }
  });

  it("is not a request for another host, port or a malformed Host", () => {
    for (const host of [
      undefined,
      "",
      "a1b2c3d4e5f6.us1.1p.dev",
      "a1b2c3d4e5f6.us1.1p-ugc.link:8443",
      "evil.a1b2c3d4e5f6.us1.1p-ugc.link",
      "a1b2c3d4e5f6.us1.1p-ugc.link.evil.test",
      "a1b2c3d4e5f6.us1.1p-ugc.link/x",
      "user@a1b2c3d4e5f6.us1.1p-ugc.link", // pii-ok -- fixture: a userinfo Host is refused
      "a1b2c3d4e5f6.us1.1p-ugc.link?x",
      "[::1",
    ]) {
      expect(isContentHostRequest(asked(host), CONTENT), String(host)).toBe(false);
    }
    expect(isContentHostRequest(asked("a1b2c3d4e5f6.us1.1p-ugc.link"), undefined)).toBe(false);
  });
});

describe("delivering an agent-made page", () => {
  it("serves it as written on the content host, sends it there from any other host, and sandboxes it with no content address", () => {
    expect(hostedDeliveryFor(asked("a1b2c3d4e5f6.us1.1p-ugc.link"), CONTENT)).toEqual({ kind: "own-origin" });
    expect(hostedDeliveryFor(asked("a1b2c3d4e5f6.us1.1p.dev"), CONTENT)).toEqual({ kind: "redirect", origin: CONTENT });
    expect(hostedDeliveryFor(asked(undefined), CONTENT)).toEqual({ kind: "redirect", origin: CONTENT });
    expect(hostedDeliveryFor(asked("a1b2c3d4e5f6.us1.1p.dev"), undefined)).toEqual({ kind: "sandboxed" });
  });

  it("is sandboxed without allow-same-origin, so the page's origin is opaque in a frame and in its own tab", () => {
    const directives = HOSTED_DOCUMENT_SANDBOX_CSP.split(/\s+/);
    expect(directives[0]).toBe("sandbox");
    expect(directives).toContain("allow-scripts");
    expect(directives).not.toContain("allow-same-origin");
    expect(directives.some((directive) => directive.startsWith("allow-top-navigation"))).toBe(false);
    expect(hostedDocumentPolicy({ kind: "sandboxed" }, "text/html; charset=utf-8")).toEqual({
      "Content-Security-Policy": HOSTED_DOCUMENT_SANDBOX_CSP,
    });
    expect(hostedDocumentPolicy({ kind: "own-origin" }, "text/html")).toEqual({});
    expect(hostedDocumentPolicy({ kind: "sandboxed" }, "image/png")).toEqual({});
  });

  it("treats only one well-formed type from the inert list as inert: pictures, media, PDF, text, JSON, scripts, styles, downloads", () => {
    for (const type of [
      "image/png",
      "IMAGE/JPEG",
      "image/webp; q=1",
      "audio/mpeg",
      "video/mp4",
      "font/woff2",
      "application/pdf",
      "text/plain; charset=utf-8",
      "application/json",
      "text/javascript",
      "text/css",
      "application/octet-stream",
    ]) {
      expect(mayRunAsPage(type), type).toBe(false);
    }
  });

  it("treats HTML, every XML type, and anything unknown, empty or malformed as a page (the agent picks a serve's type)", () => {
    for (const type of [
      "text/html",
      "TEXT/HTML; charset=utf-8",
      " text/html ",
      "image/svg+xml",
      "application/xhtml+xml",
      "text/xml",
      "application/xml",
      "application/rss+xml",
      "application/xml-dtd",
      // A browser takes the last of several types: this one is read as HTML.
      "text/plain, text/html",
      "image/png,text/html",
      "text/plain; x=1, text/html",
      "multipart/x-mixed-replace; boundary=x",
      "application/x-unknown",
      "text/html\u0000",
      "text",
      "",
      "/",
    ]) {
      expect(mayRunAsPage(type), JSON.stringify(type)).toBe(true);
    }
  });
});

describe("the redirect to the content host", () => {
  it("keeps the request's path and query", () => {
    expect(contentOriginLocation(CONTENT, "/__files__/abc/page.html?x=1&y=%20")).toBe(
      `${CONTENT}/__files__/abc/page.html?x=1&y=%20`,
    );
  });

  it("names the content origin whatever the request line holds", () => {
    for (const requestUrl of [
      "//evil.test/__files__/abc/",
      "http://evil.test/__files__/abc/",
      "/__files__/abc/../../@evil.test/",
      "/__files__/abc/\r\nSet-Cookie: x=1",
      "\\\\evil.test\\__files__\\abc\\",
    ]) {
      const location = contentOriginLocation(CONTENT, requestUrl);
      expect(new URL(location).origin, requestUrl).toBe(CONTENT);
      expect(location, requestUrl).not.toMatch(/[\r\n]/);
    }
  });
});

describe("the content host answers /__files__/ and nothing else", () => {
  function fakeRes() {
    const res = { statusCode: 200, headers: {} as Record<string, string>, body: "" };
    return Object.assign(res, {
      setHeader: (name: string, value: string) => {
        res.headers[name] = value;
      },
      end: (chunk?: string) => {
        res.body = chunk ?? "";
      },
    }) as unknown as ServerResponse & typeof res;
  }

  it("passes /__files__/ to the handler the routes named, and answers 404 to the UI, the API and a way around", async () => {
    const handler = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.end("page");
    });
    setContentHostHandler(handler);
    const page = fakeRes();
    await answerContentHostRequest({ url: "/__files__/abc/index.html" } as IncomingMessage, page);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(page.body).toBe("page");

    for (const url of [
      "/",
      "/api/sessions",
      "/__jobs__/workspace-file",
      "/ws",
      "/__files__",
      "/__files__/../api/x",
      "/__files__/%2e%2e/api/x",
      "/v1/chat",
    ]) {
      const res = fakeRes();
      await answerContentHostRequest({ url } as IncomingMessage, res);
      expect(res.statusCode, url).toBe(404);
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("answers 404 before the routes have named a handler", async () => {
    const res = fakeRes();
    await answerContentHostRequest({ url: "/__files__/abc/" } as IncomingMessage, res);
    expect(res.statusCode).toBe(404);
  });
});
