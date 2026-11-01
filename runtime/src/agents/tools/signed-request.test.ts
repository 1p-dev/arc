import { describe, expect, it, vi } from "vitest";
import {
  identityFromSeed,
  identityResult,
  MEME_TEST_ORIGIN,
  memeTestConfig,
  publicLookup,
  secretSpellings,
} from "../../signed-requests/signed-requests.test-helpers.js";
import { createSignedRequestTool, SIGNED_REQUEST_MAX_ANSWER_CHARS } from "./signed-request.js";

/**
 * `signed_request`: the agent names a destination and a path; the runtime
 * builds the URL from the operator's origin, signs it, and hands back the
 * status and the body. The agent never handles a key or a signature, and a
 * destination or path the operator did not approve sends nothing.
 */

const KEY = identityFromSeed("44".repeat(32));

function setup(
  answer: () => Response = () => Response.json({ agent: { slug: "ask-meme" } }),
  config = memeTestConfig(),
) {
  const sent: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "";
    sent.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
    return answer();
  }) as unknown as typeof fetch;
  const tool = createSignedRequestTool({
    loadConfig: () => config,
    loadIdentity: () => identityResult(KEY),
    fetchImpl,
    lookupFn: publicLookup,
  });
  const call = async (args: Record<string, unknown>) => {
    const result = await tool.execute("call-1", args, undefined, undefined);
    const text = (result.content[0] as { text: string }).text;
    return { result, text, value: JSON.parse(text) as Record<string, unknown> };
  };
  return { tool, call, sent, fetchImpl };
}

describe("signed_request", () => {
  it("is owner-only", () => {
    expect(setup().tool.ownerOnly).toBe(true);
  });

  it("lists destinations and this instance's public key id, and nothing secret", async () => {
    const { call } = setup();
    const { value, text } = await call({ action: "list" });
    expect(value.destinations).toEqual([
      { id: "meme", label: "Meme", origin: MEME_TEST_ORIGIN, pathPrefixes: ["/owner/", "/v1/"], enabled: true },
    ]);
    expect(value.instance).toEqual({ keyId: KEY.keyId, publicKey: KEY.publicKey });
    for (const secret of secretSpellings(KEY)) {
      expect(text).not.toContain(secret);
    }
  });

  it("sends a signed request to a path under the destination and returns the answer", async () => {
    const { call, sent } = setup();
    const { value, text } = await call({
      action: "send",
      destination: "meme",
      method: "POST",
      path: "/v1/agents/ask-meme/versions/3/activate",
      body: "{}",
      headers: { authorization: "Bearer guessed", "x-trace": "1" },
    });
    expect(value).toMatchObject({ status: "ok", httpStatus: 200, contentType: "application/json" });
    expect(JSON.parse(value.body as string)).toEqual({ agent: { slug: "ask-meme" } });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${MEME_TEST_ORIGIN}/v1/agents/ask-meme/versions/3/activate`);
    expect(sent[0].headers.get("signature-input")).toContain('tag="meme-owner-v1"');
    expect(sent[0].headers.get("authorization")).toBeNull();
    expect(sent[0].headers.get("x-trace")).toBe("1");
    // What the model reads carries no signature material at all.
    expect(text).not.toContain("signature");
    expect(text).not.toContain(sent[0].headers.get("signature")?.slice(6, 30) ?? "never");
    for (const secret of secretSpellings(KEY)) {
      expect(text).not.toContain(secret);
    }
  });

  it("bounds the answer it hands to the model", async () => {
    const { call } = setup(() => new Response("x".repeat(SIGNED_REQUEST_MAX_ANSWER_CHARS + 10), { status: 200 }));
    const { value } = await call({ action: "send", destination: "meme", method: "GET", path: "/owner/big" });
    expect((value.body as string).length).toBe(SIGNED_REQUEST_MAX_ANSWER_CHARS);
    expect(value.truncated).toBe(true);
  });

  it.each([
    ["an unknown destination", { destination: "other", method: "GET", path: "/v1/agents" }, "unknown_destination"],
    [
      "a disabled destination",
      { destination: "meme", method: "GET", path: "/v1/agents" },
      "destination_disabled",
      false,
    ],
    ["a path outside the prefixes", { destination: "meme", method: "GET", path: "/admin" }, "path_not_allowed"],
    ["a dot-dot escape", { destination: "meme", method: "GET", path: "/v1/../admin" }, "path_not_allowed"],
    ["an encoded escape", { destination: "meme", method: "GET", path: "/v1/%2e%2e/admin" }, "path_not_allowed"],
    ["a full URL", { destination: "meme", method: "GET", path: "https://evil.example/v1/" }, "invalid_path"],
    ["a protocol-relative URL", { destination: "meme", method: "GET", path: "//evil.example/v1/" }, "invalid_path"],
    ["a backslash", { destination: "meme", method: "GET", path: "/v1\\..\\admin" }, "invalid_path"],
    ["an unknown method", { destination: "meme", method: "TRACE", path: "/v1/agents" }, "invalid_method"],
    ["a body on a GET", { destination: "meme", method: "GET", path: "/v1/agents", body: "{}" }, "invalid_body"],
    [
      "a header with a line break",
      { destination: "meme", method: "GET", path: "/v1/agents", headers: { "x-a": "1\r\nx-b: 2" } },
      "invalid_headers",
    ],
  ] as Array<[string, Record<string, unknown>, string, boolean?]>)(
    "refuses %s and sends nothing",
    async (_name, args, code, enabled = true) => {
      const { call, fetchImpl } = setup(undefined, memeTestConfig({ enabled }));
      const { value } = await call({ action: "send", ...args });
      expect(value).toMatchObject({ status: "refused", code });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );
});
