import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerRouterHostRequest,
  isRouterHostRequest,
  resetRouterOriginWarningForTests,
  resolveRouterOrigin,
  ROUTER_URL_ENV_NAME,
  setRouterHostHandler,
} from "./router-origin.js";

const PUBLIC = "https://mai.example.io";
const CONTENT = "https://mai.1p-ugc.example";
const ROUTER = "https://mai-router.1p-ugc.example";

function env(routerUrl: string | undefined, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PLAYER_ONE_PUBLIC_URL: PUBLIC,
    PLAYER_ONE_CONTENT_URL: CONTENT,
    ...(routerUrl === undefined ? {} : { [ROUTER_URL_ENV_NAME]: routerUrl }),
    ...extra,
  };
}

function asked(host: string | undefined): { headers: Record<string, string | undefined> } {
  return { headers: { host } };
}

afterEach(() => {
  resetRouterOriginWarningForTests();
  setRouterHostHandler(undefined);
});

describe("resolveRouterOrigin", () => {
  it("accepts a dedicated origin distinct from both public UI and content origins", () => {
    expect(resolveRouterOrigin(env(`${ROUTER}/`))).toBe(ROUTER);
    expect(resolveRouterOrigin(env(" http://router.test:18790 "))).toBe("http://router.test:18790");
  });

  it("fails closed when unset or malformed", () => {
    const badUrls = [
      undefined,
      "",
      "   ",
      "ftp://router.example",
      "not-a-url",
      "https://user:pass@router.example", // secret-scan-ok -- malformed URL fixture with userinfo
      `${ROUTER}/subpath`,
    ];
    for (const bad of badUrls) {
      expect(resolveRouterOrigin(env(bad)), String(bad)).toBeUndefined();
    }
  });

  it("rejects loopback hosts including trailing dots", () => {
    for (const loopback of [
      "http://localhost:8080",
      "http://localhost.:8080",
      "http://127.0.0.1:18789",
      "http://[::1]:18789",
    ]) {
      expect(resolveRouterOrigin(env(loopback)), loopback).toBeUndefined();
    }
  });

  it("rejects when PLAYER_ONE_PUBLIC_URL is missing", () => {
    expect(resolveRouterOrigin(env(ROUTER, { PLAYER_ONE_PUBLIC_URL: undefined }))).toBeUndefined();
  });

  it("rejects when matching the UI origin or the content origin", () => {
    expect(resolveRouterOrigin(env(PUBLIC))).toBeUndefined();
    expect(resolveRouterOrigin(env(`${PUBLIC}:443`))).toBeUndefined();
    expect(resolveRouterOrigin(env("https://mai.example.io."))).toBeUndefined();
    expect(resolveRouterOrigin(env(CONTENT))).toBeUndefined();
    expect(resolveRouterOrigin(env(`${CONTENT}:443`))).toBeUndefined();
    expect(resolveRouterOrigin(env("https://mai.1p-ugc.example."))).toBeUndefined();
  });
});

describe("isRouterHostRequest", () => {
  it("matches exact authority and rejects malformed or foreign hosts", () => {
    expect(isRouterHostRequest(asked("mai-router.1p-ugc.example"), ROUTER)).toBe(true);
    expect(isRouterHostRequest(asked("mai-router.1p-ugc.example:443"), ROUTER)).toBe(true);
    expect(isRouterHostRequest(asked("mai-router.1p-ugc.example."), ROUTER)).toBe(true);

    for (const bad of [
      undefined,
      "",
      "mai.example.io",
      "mai.1p-ugc.example",
      "mai-router.1p-ugc.example:8443",
      "user@mai-router.1p-ugc.example", // pii-ok -- synthetic hostile Host header fixture with userinfo
      "mai-router.1p-ugc.example/foo",
      "mai-router.1p-ugc.example?x=1",
    ]) {
      expect(isRouterHostRequest(asked(bad), ROUTER), String(bad)).toBe(false);
    }
    expect(isRouterHostRequest(asked("mai-router.1p-ugc.example"), undefined)).toBe(false);
  });
});

describe("answerRouterHostRequest", () => {
  it("dispatches /__router__/ to the router handler and returns 404 for everything else", async () => {
    const seen: string[] = [];
    setRouterHostHandler((req, res) => {
      seen.push(req.url ?? "");
      res.statusCode = 200;
      res.end("ok");
    });

    const invoke = async (url: string) => {
      const headers: Record<string, string> = {};
      const res = {
        statusCode: 0,
        body: "",
        setHeader: vi.fn((k: string, v: string) => {
          headers[k.toLowerCase()] = v;
        }),
        end: vi.fn((chunk?: string) => {
          res.body = chunk ?? "";
        }),
      };
      await answerRouterHostRequest({ url } as IncomingMessage, res as unknown as ServerResponse);
      return { status: res.statusCode, body: res.body, headers };
    };

    const allowed = await invoke("/__router__/cliproxy/");
    expect(allowed.status).toBe(200);
    expect(seen).toEqual(["/__router__/cliproxy/"]);

    for (const blocked of ["/", "/api/auth/me", "/__files__/abc/", "/ws", "/__router__extra/cliproxy/"]) {
      const result = await invoke(blocked);
      expect(result.status, blocked).toBe(404);
      expect(result.headers["cache-control"]).toBe("no-store");
    }
  });
});
