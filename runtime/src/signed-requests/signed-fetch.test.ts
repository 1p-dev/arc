import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2aIdentityResult } from "../a2a/identity.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { contentDigestHeaderValue, verifyRequestWithProfile } from "../infra/http-message-signatures.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { SignedRequestRefusedError } from "./destinations.js";
import { MEME_OWNER_SIGNATURE_PROFILE } from "./profiles.js";
import { createSignedDestinationFetch, SIGNED_REQUEST_EVENT, SIGNED_REQUEST_REFUSED_EVENT } from "./signed-fetch.js";
import {
  identityFromSeed,
  identityResult,
  MEME_TEST_ORIGIN,
  memeTestConfig,
  publicLookup,
  secretSpellings,
} from "./signed-requests.test-helpers.js";

/**
 * The signing fetch, end to end through the real outbound guard, with the
 * network replaced at the guard's own `fetchImpl` seam.
 *
 * The refusal table is the allow-list: every case must end with nothing sent
 * AND the identity never loaded, which is what "nothing is signed" means here
 * (the key is only read after the destination has said yes).
 */

const KEY_A = identityFromSeed("11".repeat(32));
const KEY_B = identityFromSeed("22".repeat(32));

type Sent = { url: string; method: string; headers: Headers; body: string };

function network(answer: () => Response = () => new Response('{"ok":true}', { status: 200 })) {
  const sent: Sent[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body =
      init?.body === undefined || init.body === null ? "" : Buffer.from(init.body as Uint8Array).toString("utf8");
    sent.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
    return answer();
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

function signedFetch(params: {
  config?: PlayerOneConfig;
  identity?: () => A2aIdentityResult;
  fetchImpl: typeof fetch;
  lookupFn?: LookupFn;
  destinationId?: string;
}) {
  return createSignedDestinationFetch({
    destinationId: params.destinationId ?? "meme",
    via: "tool",
    loadConfig: () => params.config ?? memeTestConfig(),
    loadIdentity: params.identity ?? (() => identityResult(KEY_A)),
    fetchImpl: params.fetchImpl,
    lookupFn: params.lookupFn ?? publicLookup,
  });
}

let logDirectory: string;
let unregister: () => void;
const records: string[] = [];
const journal = () => records.join("\n");

beforeAll(() => {
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "signed-fetch-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregister = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregister();
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
});

describe("a request to an allowed destination", () => {
  it("is signed under the Meme profile, GETs carrying Content-Type and the empty body's digest", async () => {
    const { sent, fetchImpl } = network();
    const response = await signedFetch({ fetchImpl })(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "GET" });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    const headers = sent[0].headers;
    expect(headers.get("signature-input")).toMatch(
      new RegExp(
        `^meme=\\(.*\\);created=\\d+;expires=\\d+;keyid="${KEY_A.keyId}";alg="ed25519";nonce="[^"]+";tag="meme-owner-v1"$`,
      ),
    );
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("content-digest")).toBe(contentDigestHeaderValue(""));
    expect(headers.get("authorization")).toBeNull();
  });

  it("verifies under the Meme profile exactly as it went out, query included", async () => {
    const { sent, fetchImpl } = network();
    const body = '{"bytes":1024}';
    await signedFetch({ fetchImpl })(`${MEME_TEST_ORIGIN}/v1/agents/ask-meme/versions?dryRun=1`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });
    const [request] = sent;
    expect(request.url).toBe(`${MEME_TEST_ORIGIN}/v1/agents/ask-meme/versions?dryRun=1`);
    expect(request.body).toBe(body);
    const verdict = await verifyRequestWithProfile(MEME_OWNER_SIGNATURE_PROFILE, {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: request.body,
      lookupPeerPublicKey: (keyId) => (keyId === KEY_A.keyId ? KEY_A.publicKey : null),
    });
    expect(verdict).toMatchObject({ ok: true, keyId: KEY_A.keyId });
  });

  it("drops a caller's own signature, digest and credentials, so only this instance's signature goes out", async () => {
    const { sent, fetchImpl } = network();
    await signedFetch({ fetchImpl })(`${MEME_TEST_ORIGIN}/owner/mcp`, {
      method: "POST",
      body: "{}",
      headers: {
        signature: "evil=:AAAA:",
        "signature-input": 'evil=("@method");tag="easy-a2a-v1"',
        "content-digest": "sha-256=:AAAA:",
        authorization: "Bearer leaked-host-key",
        cookie: "session=1",
        "x-request-note": "kept",
      },
    });
    const headers = sent[0].headers;
    expect(headers.get("signature")).toMatch(/^meme=:[^,]+:$/);
    expect(headers.get("signature-input")).not.toContain("evil");
    expect(headers.get("content-digest")).toBe(contentDigestHeaderValue("{}"));
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("x-request-note")).toBe("kept");
  });

  it("signs with a rotated key from the very next request", async () => {
    const { sent, fetchImpl } = network();
    let current = KEY_A;
    const send = signedFetch({ fetchImpl, identity: () => identityResult(current) });
    await send(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "POST", body: "{}" });
    current = KEY_B;
    await send(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "POST", body: "{}" });
    expect(sent[0].headers.get("signature-input")).toContain(`keyid="${KEY_A.keyId}"`);
    expect(sent[1].headers.get("signature-input")).toContain(`keyid="${KEY_B.keyId}"`);
  });

  it("logs the destination, method, path, status and timing, and never the query, body or signature", async () => {
    const { sent, fetchImpl } = network(() => new Response('{"secretAnswer":"do-not-log"}', { status: 201 }));
    await signedFetch({ fetchImpl })(`${MEME_TEST_ORIGIN}/v1/agents/ask-meme/versions?token=do-not-log`, {
      method: "POST",
      body: '{"note":"do-not-log"}',
    });
    const lines = records.filter((line) => line.includes(`evt=${SIGNED_REQUEST_EVENT} `));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("destination=meme");
    expect(lines[0]).toContain("method=POST");
    expect(lines[0]).toContain("path=/v1/agents/ask-meme/versions");
    expect(lines[0]).toContain("status=201");
    expect(lines[0]).toMatch(/ms=\d+/);
    const all = journal();
    expect(all).not.toContain("do-not-log");
    const signature = sent[0].headers.get("signature") ?? "";
    expect(signature.length).toBeGreaterThan(20);
    expect(all).not.toContain(signature.slice(6, 40));
  });
});

describe("a request the allow-list does not cover is refused, and nothing is signed or sent", () => {
  const cases: Array<
    [string, { config?: PlayerOneConfig; destinationId?: string; url: string; method?: string }, string]
  > = [
    [
      "an unknown destination",
      { destinationId: "elsewhere", url: `${MEME_TEST_ORIGIN}/owner/mcp` },
      "unknown_destination",
    ],
    [
      "a prototype key as a destination id",
      { destinationId: "__proto__", url: `${MEME_TEST_ORIGIN}/owner/mcp` },
      "unknown_destination",
    ],
    [
      "a disabled destination",
      { config: memeTestConfig({ enabled: false }), url: `${MEME_TEST_ORIGIN}/owner/mcp` },
      "destination_disabled",
    ],
    ["another host", { url: "https://evil.example/owner/mcp" }, "wrong_origin"],
    ["plain http", { url: "http://us.meme.example/owner/mcp" }, "wrong_origin"],
    ["another port", { url: "https://us.meme.example:8443/owner/mcp" }, "wrong_origin"],
    ["credentials in the URL", { url: "https://user:pw@us.meme.example/owner/mcp" }, "invalid_request"], // pii-ok: a refused credential URL, synthetic
    ["a path outside the prefixes", { url: `${MEME_TEST_ORIGIN}/admin/keys` }, "path_not_allowed"],
    ["the prefix without its slash", { url: `${MEME_TEST_ORIGIN}/owner` }, "path_not_allowed"],
    ["a dot-dot escape", { url: `${MEME_TEST_ORIGIN}/owner/../admin` }, "path_not_allowed"],
    ["a percent-encoded dot-dot escape", { url: `${MEME_TEST_ORIGIN}/owner/%2e%2e/admin` }, "path_not_allowed"],
    ["an encoded slash", { url: `${MEME_TEST_ORIGIN}/owner/..%2fadmin` }, "path_not_allowed"],
    ["a double-encoded escape", { url: `${MEME_TEST_ORIGIN}/owner/%252e%252e/admin` }, "path_not_allowed"],
    ["a backslash escape", { url: `${MEME_TEST_ORIGIN}/owner\\..\\admin` }, "path_not_allowed"],
    ["an empty segment", { url: `${MEME_TEST_ORIGIN}/owner//mcp` }, "path_not_allowed"],
    ["an encoded NUL", { url: `${MEME_TEST_ORIGIN}/owner/mcp%00` }, "path_not_allowed"],
    ["a ..; path parameter", { url: `${MEME_TEST_ORIGIN}/owner/..;/admin` }, "path_not_allowed"],
    ["a path parameter", { url: `${MEME_TEST_ORIGIN}/owner/mcp;jsessionid=1` }, "path_not_allowed"],
    ["a %u escape", { url: `${MEME_TEST_ORIGIN}/owner/%u002e%u002e/admin` }, "path_not_allowed"],
    ["an overlong UTF-8 dot", { url: `${MEME_TEST_ORIGIN}/owner/%c0%ae%c0%ae/admin` }, "path_not_allowed"],
    ["fullwidth dots and slash", { url: `${MEME_TEST_ORIGIN}/owner/\uff0e\uff0e\uff0fadmin` }, "path_not_allowed"],
    ["a two-dot leader", { url: `${MEME_TEST_ORIGIN}/owner/\u2025/admin` }, "path_not_allowed"],
    ["any percent escape", { url: `${MEME_TEST_ORIGIN}/owner/a%20b` }, "path_not_allowed"],
    ["a fragment", { url: `${MEME_TEST_ORIGIN}/owner/mcp#x` }, "invalid_request"],
    ["a method outside the set", { url: `${MEME_TEST_ORIGIN}/owner/mcp`, method: "TRACE" }, "invalid_request"],
  ];

  it.each(cases)("%s", async (_name, request, reason) => {
    const { sent, fetchImpl } = network();
    const identity = vi.fn(() => identityResult(KEY_A));
    const send = signedFetch({ fetchImpl, identity, config: request.config, destinationId: request.destinationId });
    const outcome = await send(request.url, { method: request.method ?? "GET" }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(SignedRequestRefusedError);
    expect((outcome as SignedRequestRefusedError).reason).toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(identity).not.toHaveBeenCalled();
    const refusal = records.find((line) => line.includes(`evt=${SIGNED_REQUEST_REFUSED_EVENT} `));
    expect(refusal).toContain(`reason=${reason}`);
  });

  it("refuses when this instance's identity cannot be read", async () => {
    const { fetchImpl } = network();
    const send = signedFetch({
      fetchImpl,
      identity: () => ({
        ok: false,
        reason: "corrupt_identity_file",
        detail: "/data/state/a2a/identity.json is damaged",
      }),
    });
    const outcome = await send(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "GET" }).catch((error: unknown) => error);
    expect((outcome as SignedRequestRefusedError).reason).toBe("identity_unavailable");
    expect(String(outcome)).not.toContain("/data/state");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a destination name that resolves into a private network", async () => {
    const { fetchImpl } = network();
    const privateLookup = (async () => [{ address: "10.0.0.7", family: 4 }]) as unknown as LookupFn;
    const send = signedFetch({ fetchImpl, lookupFn: privateLookup });
    const outcome = await send(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "GET" }).catch((error: unknown) => error);
    expect((outcome as SignedRequestRefusedError).reason).toBe("destination_not_reachable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the private key never leaves the signer", () => {
  it("appears in no log line, error, header or response, on success or refusal", async () => {
    const { sent, fetchImpl } = network(() => new Response("refused", { status: 401 }));
    const send = signedFetch({ fetchImpl });
    const ok = await send(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "POST", body: "{}" });
    const answered = await ok.text();
    const refused = await send(`${MEME_TEST_ORIGIN}/admin`, { method: "GET" }).catch((error: unknown) => error);
    const unavailable = await signedFetch({
      fetchImpl,
      identity: () => ({ ok: false, reason: "unwritable_identity_file", detail: "nope" }),
    })(`${MEME_TEST_ORIGIN}/owner/mcp`, { method: "GET" }).catch((error: unknown) => error);
    const surfaces = [
      journal(),
      answered,
      String(refused),
      JSON.stringify(refused),
      String(unavailable),
      ...sent.flatMap((request) => [...request.headers.values(), request.body, request.url]),
    ].join("\n");
    for (const secret of secretSpellings(KEY_A)) {
      expect(surfaces).not.toContain(secret);
    }
    expect(surfaces).not.toContain("PRIVATE KEY");
  });
});
