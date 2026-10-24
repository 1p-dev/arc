import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createConnectionOAuthHttpHandler } from "../../runtime/src/connections/http.js";

function responseHarness() {
  const headers = new Map<string, string>();
  let body = "";
  const response = {
    statusCode: 0,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    end(value?: string) {
      body = value ?? "";
    },
  } as unknown as ServerResponse;
  return { response, headers, body: () => body };
}

describe("generic gateway OAuth callback route", () => {
  it("owns the retired one-segment relay callback too, answering it as an unknown path", async () => {
    const oauthCallback = vi.fn();
    const handler = createConnectionOAuthHttpHandler({
      service: { hasAdapter: vi.fn(() => false), oauthCallback } as never,
    });
    const harness = responseHarness();

    await expect(
      handler({ method: "GET", url: "/oauth/callback?state=legacy" } as IncomingMessage, harness.response),
    ).resolves.toBe(true);
    expect(harness.response.statusCode).toBe(404);
    expect(harness.body()).toBe("Not Found");
    expect(oauthCallback).not.toHaveBeenCalled();
  });

  it("returns a real 404 for unknown or malformed OAuth adapter paths", async () => {
    const oauthCallback = vi.fn();
    const handler = createConnectionOAuthHttpHandler({
      service: {
        hasAdapter: (id: string) => id === "google-workspace",
        oauthCallback,
      } as never,
    });

    for (const url of [
      "/oauth/unknown/callback",
      "/oauth/google-workspace",
      "/oauth/google-workspace/extra",
      "/oauth/google-workspace/callback/extra",
      "/oauth/bad_adapter/callback",
    ]) {
      const harness = responseHarness();
      const handled = await handler({ method: "GET", url } as IncomingMessage, harness.response);
      expect(handled).toBe(true);
      expect(harness.response.statusCode).toBe(404);
      expect(harness.body()).toBe("Not Found");
    }
    expect(oauthCallback).not.toHaveBeenCalled();
  });

  it("dispatches only the exact registered adapter callback", async () => {
    const oauthCallback = vi.fn(async () => ({
      statusCode: 200,
      html: "<!doctype html><title>Connected</title>",
    }));
    const handler = createConnectionOAuthHttpHandler({
      service: {
        hasAdapter: (id: string) => id === "google-workspace",
        oauthCallback,
      } as never,
    });
    const harness = responseHarness();

    const handled = await handler(
      {
        method: "GET",
        url: "/oauth/google-workspace/callback?state=opaque&code=temporary",
      } as IncomingMessage,
      harness.response,
    );

    expect(handled).toBe(true);
    expect(harness.response.statusCode).toBe(200);
    expect(harness.headers.get("cache-control")).toBe("no-store");
    expect(harness.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(oauthCallback).toHaveBeenCalledWith("google-workspace", {
      state: "opaque",
      code: "temporary", // secret-scan-ok: synthetic one-use code
      error: undefined,
    });
  });
});
