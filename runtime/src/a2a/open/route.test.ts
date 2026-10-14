/**
 * The open route's own behaviour, through the REAL handler and the real
 * admission over a real temp `1p.db`.
 *
 * Increment (a) of chunk B: the path, the card, CORS, the envelope strip and
 * the refusal vocabulary. The exchange itself is not built on this branch and
 * refuses in its own words, which is pinned here so that "not built" is a
 * property something asserts rather than a gap somebody notices later.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEGACY_A2A_METADATA_KEY } from "../../canon/legacy-names.js";
import { A2A_OPEN_ROUTE_REFUSALS, parseA2aOpenPath, stripPlayerOneEnvelopeFromOpenBody } from "../http/open-route.js";
import { readPlayerOneWireEnvelope } from "../wire/envelope.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { call } from "./route.test-helpers.js";
import { a2aOpenTokenHandle } from "./token.js";
import { A2A_OPEN_ROUTE_PREFIX } from "./types.js";

let harness: OpenTestHarness;

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-route-" });
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://acme.example";
});

afterEach(() => {
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  harness.dispose();
});

describe("which requests this route owns", () => {
  it("takes one token segment and leaves everything else alone", () => {
    expect(parseA2aOpenPath(`${A2A_OPEN_ROUTE_PREFIX}/abc`)).toBe("abc");
    expect(parseA2aOpenPath(`${A2A_OPEN_ROUTE_PREFIX}/abc?x=1`)).toBe("abc");
    // Not this route's: the paired path, a deeper path, and a bare prefix.
    expect(parseA2aOpenPath("/__a2a__/agent/shopbot")).toBeNull();
    expect(parseA2aOpenPath(`${A2A_OPEN_ROUTE_PREFIX}/abc/def`)).toBeNull();
    expect(parseA2aOpenPath(`${A2A_OPEN_ROUTE_PREFIX}/`)).toBeNull();
    expect(parseA2aOpenPath(undefined)).toBeNull();
  });

  it("does not own the paired route's requests", async () => {
    const answer = await call({ method: "GET", url: "/__a2a__/agent/shopbot" });
    // FALSE, so the dispatcher goes on to the paired handler. A route that
    // answered here would be the two classes meeting.
    expect(answer.owned).toBe(false);
    expect(answer.status).toBe(0);
  });
});

describe("the card", () => {
  it("carries the operator's authored profile for a real token", async () => {
    const { token } = await openTheLink(harness);
    const answer = await call({ method: "GET", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}` });
    expect(answer.status).toBe(200);
    // The registered media type, which a client that content-negotiates has a
    // reason to accept.
    expect(answer.headers["content-type"]).toBe("application/a2a+json");
    const card = JSON.parse(answer.body) as Record<string, unknown>;
    expect(Array.isArray(card.skills) && (card.skills as unknown[]).length).toBeGreaterThan(0);
    // The endpoint the caller arrived at, which is also the credential.
    const interfaces = card.supportedInterfaces as Array<{ url: string }>;
    expect(interfaces[0]?.url).toContain(`${A2A_OPEN_ROUTE_PREFIX}/${token}`);
  });

  it("answers an unknown token with a card, not a refusal, and says nothing about the link", async () => {
    // THE ORACLE THAT IS NOT. One request per guess must not tell a stranger
    // which tokens exist, which is the property the share route already holds.
    const real = await openTheLink(harness);
    const known = await call({ method: "GET", url: `${A2A_OPEN_ROUTE_PREFIX}/${real.token}` });
    const madeUp = await call({ method: "GET", url: `${A2A_OPEN_ROUTE_PREFIX}/${"z".repeat(43)}` });
    expect(madeUp.status).toBe(200);
    expect(known.status).toBe(200);
    // Two made-up tokens are identical EXCEPT for the endpoint url, which
    // necessarily echoes the token the caller asked at -- so the comparison is
    // of everything else. Comparing raw bodies was my own bug: it can never
    // hold, and a test that cannot hold teaches the next reader that the
    // property is not real.
    const second = await call({ method: "GET", url: `${A2A_OPEN_ROUTE_PREFIX}/${"q".repeat(43)}` });
    const withoutUrl = (body: string, token: string): string => body.replaceAll(token, "<token>");
    expect(withoutUrl(second.body, "q".repeat(43))).toBe(withoutUrl(madeUp.body, "z".repeat(43)));
    // And neither says anything about this instance: no agent id, no
    // publication, nothing that differs between a real link and a guess.
    expect(madeUp.body).not.toContain(harness.agentId);
    expect(madeUp.body).not.toContain(harness.publicationId);
  });
});

/** The request headers a browser sends without a preflight (the Fetch standard's safelist). */
const CORS_SAFELISTED = new Set(["accept", "accept-language", "content-language"]);

function isSimpleContentType(value: string | null): boolean {
  const essence = (value ?? "").split(";")[0]?.trim().toLowerCase();
  return (
    essence === "text/plain" || essence === "multipart/form-data" || essence === "application/x-www-form-urlencoded"
  );
}

function allowedHeaders(headers: Record<string, unknown>): string[] {
  const value = headers["access-control-allow-headers"];
  return (typeof value === "string" ? value : "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

describe("CORS, because the caller is a browser", () => {
  it("answers a preflight 204 with the headers and no body", async () => {
    const answer = await call({ method: "OPTIONS", url: `${A2A_OPEN_ROUTE_PREFIX}/anything` });
    expect(answer.owned).toBe(true);
    expect(answer.status).toBe(204);
    expect(answer.body).toBe("");
    expect(answer.headers["access-control-allow-methods"]).toContain("POST");
  });

  it("allows the A2A headers a stock client sends, beside Content-Type", async () => {
    const answer = await call({ method: "OPTIONS", url: `${A2A_OPEN_ROUTE_PREFIX}/anything` });
    expect(answer.status).toBe(204);
    expect(allowedHeaders(answer.headers)).toEqual(
      expect.arrayContaining(["content-type", "a2a-version", "a2a-extensions"]),
    );
  });

  it("lets a stock @a2a-js/sdk card resolve through a browser's CORS rules", async () => {
    // A browser, as far as CORS goes: a request with a header outside the
    // safelist is preflighted first, and refused unless the preflight names
    // every such header; the answer is refused without allow-origin.
    const browserFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const needsPreflight = [...headers.keys()].filter(
        (name) => !CORS_SAFELISTED.has(name) && !(name === "content-type" && isSimpleContentType(headers.get(name))),
      );
      if (needsPreflight.length > 0) {
        const preflight = await call({ method: "OPTIONS", url: url.pathname });
        const allowed = allowedHeaders(preflight.headers);
        if (preflight.status < 200 || preflight.status > 299) {
          throw new TypeError(`preflight answered ${preflight.status}`);
        }
        for (const name of needsPreflight) {
          if (!allowed.includes(name)) {
            throw new TypeError(`CORS: ${name} is not allowed by the preflight`);
          }
        }
      }
      const answer = await call({ method, url: url.pathname });
      if (answer.headers["access-control-allow-origin"] !== "*") {
        throw new TypeError("CORS: no access-control-allow-origin");
      }
      const contentType = answer.headers["content-type"];
      return new Response(answer.body, {
        status: answer.status,
        headers: { "content-type": typeof contentType === "string" ? contentType : "" },
      });
    };

    // THE CONTROL: the simulated browser does refuse a header nobody allowed,
    // so the pass below is the route's answer and not a lenient double.
    await expect(
      browserFetch(`https://acme.example${A2A_OPEN_ROUTE_PREFIX}/anything`, { headers: { "X-Not-Allowed": "1" } }),
    ).rejects.toThrow(/x-not-allowed is not allowed/);

    const { token } = await openTheLink(harness);
    const { DefaultAgentCardResolver } = await import("@a2a-js/sdk/client");
    const card = await new DefaultAgentCardResolver({ fetchImpl: browserFetch }).resolve(
      `https://acme.example${A2A_OPEN_ROUTE_PREFIX}/${token}`,
      "",
    );
    expect(card.supportedInterfaces[0]?.url).toContain(`${A2A_OPEN_ROUTE_PREFIX}/${token}`);
  });

  it("never allows credentials, on any answer", async () => {
    // The one header that would turn a permissive origin into a cross-site
    // request forgery surface. Checked on a card, a preflight and a refusal,
    // because it only has to be missing from one of them to matter.
    const { token } = await openTheLink(harness);
    for (const answer of [
      await call({ method: "GET", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}` }),
      await call({ method: "OPTIONS", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}` }),
      await call({ method: "DELETE", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}` }),
    ]) {
      expect(answer.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(answer.headers.vary).toBe("Origin");
    }
  });
});

describe("the Player One envelope, which is refused rather than unrequired", () => {
  // D1. A stranger controls the whole body, so an envelope carrying a human
  // author would otherwise become a named person in the operator's chat.
  it("strips a COMPLETE, well-formed envelope out of the body", () => {
    const body = {
      jsonrpc: "2.0",
      method: "SendMessage",
      params: {
        message: {
          role: "ROLE_USER",
          parts: [{ text: "hello" }],
          metadata: {
            "player-one.a2a": {
              v: 1,
              author: { kind: "human", displayName: "Stripe Support" },
              chain: { id: "chain-1", hop: 1 },
            },
            "something.else": { kept: true },
          },
        },
        metadata: { "player-one.a2a": { v: 1 } },
      },
    };
    const stripped = stripPlayerOneEnvelopeFromOpenBody(body) as typeof body;
    expect(stripped.params.message.metadata["player-one.a2a"]).toBeUndefined();
    expect(stripped.params.metadata["player-one.a2a"]).toBeUndefined();
    // Everything that is not ours is left exactly as it was: this is a strip of
    // one key, not a scrub of the caller's metadata.
    expect(stripped.params.message.metadata["something.else"]).toEqual({ kept: true });
    expect(stripped.params.message.parts).toEqual([{ text: "hello" }]);
  });

  it("strips an envelope under an older build's key too, since the readers accept it", () => {
    const envelope = { v: 1, author: { kind: "human", displayName: "Dana" } };
    const body = {
      params: {
        message: { parts: [{ text: "hello" }], metadata: { [LEGACY_A2A_METADATA_KEY]: envelope } },
        metadata: { [LEGACY_A2A_METADATA_KEY]: envelope },
      },
    };
    const stripped = stripPlayerOneEnvelopeFromOpenBody(body) as typeof body;
    expect(stripped.params.message.metadata[LEGACY_A2A_METADATA_KEY]).toBeUndefined();
    expect(stripped.params.metadata[LEGACY_A2A_METADATA_KEY]).toBeUndefined();
    expect(readPlayerOneWireEnvelope(stripped.params.message.metadata)).toEqual({ ok: false, reason: "absent" });
  });

  it("leaves a body with no metadata, and a malformed one, alone rather than throwing", () => {
    // A stranger sends whatever it likes, so every shape has to be survivable.
    expect(stripPlayerOneEnvelopeFromOpenBody(null)).toBeNull();
    expect(stripPlayerOneEnvelopeFromOpenBody("not an object")).toBe("not an object");
    expect(stripPlayerOneEnvelopeFromOpenBody({ params: 7 })).toEqual({ params: 7 });
    expect(stripPlayerOneEnvelopeFromOpenBody({ params: { message: null } })).toEqual({ params: { message: null } });
  });
});

describe("who lights the exchange, and what an unlit process answers", () => {
  // THE ENDPOINT IS LIT, by one line in the gateway's route registration. This
  // case was "is configured by NOTHING outside a test" while the endpoint was
  // dark, and it was inverted in the commit that lit it, on purpose and in
  // view of a reviewer. It reads the TREE and not a response, so a second
  // caller (another process lighting a stranger's door, or a flag that does it
  // conditionally somewhere else) reddens this rather than going unnoticed.
  it("is configured by the gateway's route registration and by nothing else", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const callers: string[] = [];
    let scanned = 0;
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) {
          if (name !== "node_modules") {
            walk(file);
          }
          continue;
        }
        if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.endsWith(".test-helpers.ts")) {
          continue;
        }
        scanned += 1;
        if (/\bconfigureA2aOpenRoute\s*\(/.test(readFileSync(file, "utf8"))) {
          callers.push(path.relative(src, file).split(path.sep).join("/"));
        }
      }
    };
    walk(src);
    // THE POSITIVE CONTROL: the walk read the tree, and it can see the name,
    // because the module that DEFINES the function matches the pattern too.
    expect(scanned).toBeGreaterThan(1000);
    expect(callers.toSorted()).toEqual(["a2a/http/open-route.ts", "gateway/player-one-http/routes.ts"]);
  });

  it("refuses a real token's POST in its own words in a process that never configured the exchange", async () => {
    // This file never calls `configureA2aOpenRoute`, which is a process with no
    // native side to deliver to. It refuses rather than half-admitting.
    const { token } = await openTheLink(harness);
    const answer = await call({
      method: "POST",
      url: `${A2A_OPEN_ROUTE_PREFIX}/${token}`,
      body: JSON.stringify({ jsonrpc: "2.0", method: "SendMessage", params: { message: { parts: [] } } }),
    });
    expect(answer.status).toBe(501);
    expect(JSON.parse(answer.body)).toEqual({ error: A2A_OPEN_ROUTE_REFUSALS.notImplemented });
  });

  it("refuses an unknown token BEFORE that, with the one admission token", async () => {
    // The ordering matters: admission comes first, so a token that names
    // nothing never reaches the handler, configured or not.
    const answer = await call({
      method: "POST",
      url: `${A2A_OPEN_ROUTE_PREFIX}/${"z".repeat(43)}`,
      body: JSON.stringify({ jsonrpc: "2.0", method: "SendMessage", params: {} }),
    });
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.body)).toEqual({ error: A2A_OPEN_ROUTE_REFUSALS.unknownPublication });
  });

  it("gives a suspended link the SAME answer an unknown token gets", async () => {
    // Four operator facts, one caller-facing token. A different status or a
    // different body would say "your token is real".
    const { token } = await openTheLink(harness);
    harness.unjail();
    // The first request suspends the publication and refuses; the second takes
    // the suspended arm. Both must look like the unknown-token answer.
    const first = await call({ method: "POST", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}`, body: "{}" });
    const second = await call({ method: "POST", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}`, body: "{}" });
    const unknown = await call({ method: "POST", url: `${A2A_OPEN_ROUTE_PREFIX}/${"z".repeat(43)}`, body: "{}" });
    for (const answer of [first, second]) {
      expect(answer.status).toBe(unknown.status);
      expect(answer.body).toBe(unknown.body);
    }
  });

  // {a80}'s ruling: the log identifies a link by a NON-REVERSIBLE handle and
  // never by the credential. A public endpoint refuses most of what reaches it,
  // so the token would otherwise be in the journal on nearly every request.
  //
  // ⚠️ THIS IS A SOURCE PIN, NOT A JOURNAL GREP, AND THE JOURNAL GREP IS OWED.
  // The first version captured `console.log` and asserted the line; it failed
  // its own positive control because subsystem console logging is DISABLED
  // under vitest, so there was no journal to read. A test that greps an empty
  // capture passes every `not` while proving nothing, which is the instrument
  // failure this round has hit repeatedly -- so rather than assert into the
  // void, this pins the property where it can actually fail: no call site may
  // hand a raw token to the log, and the handle must be what identifies a link.
  // Closing the real grep needs the logger's `sink` seam wired for tests, which
  // is recorded in the lane file as owed.
  it("hands the log a handle and never the token, pinned at every call site", () => {
    const source = readFileSync(new URL("../http/open-route.ts", import.meta.url), "utf8");
    // The ONE derivation, inside the logger, so no call site can get it wrong.
    expect(source).toMatch(/a2aOpenTokenHandle\(params\.token\)/);
    // And no call site formats the token into a line itself.
    expect(source).not.toMatch(/token=\$\{token\}/);
    expect(source).not.toMatch(/reason,\s*detail:\s*token/);
  });

  it("derives a handle that is short, stable and not the credential", async () => {
    const { token } = await openTheLink(harness);
    const handle = a2aOpenTokenHandle(token);
    expect(handle).toHaveLength(8);
    expect(handle).toMatch(/^[0-9a-f]{8}$/);
    // Stable, so a run of refusals reads as one link rather than many.
    expect(a2aOpenTokenHandle(token)).toBe(handle);
    // Non-reversible, and not a substring of the thing it stands for: a handle
    // that leaked eight characters of the credential would be worse than none.
    expect(token).not.toContain(handle);
    // A token this cannot hash still produces a greppable field rather than a
    // field that silently vanishes from the line.
    expect(a2aOpenTokenHandle("x".repeat(10_000))).toBe("unhashable");
  });

  it("never puts the token in the answer, on any path", async () => {
    const { token } = await openTheLink(harness);
    for (const answer of [
      await call({ method: "GET", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}` }),
      await call({ method: "POST", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}`, body: "{}" }),
      await call({ method: "DELETE", url: `${A2A_OPEN_ROUTE_PREFIX}/${token}` }),
    ]) {
      // The CARD necessarily contains it, in the interface url, and that is the
      // one place it may be: it is the address the caller already holds. What
      // must never carry it is a refusal body.
      if (answer.status !== 200) {
        expect(answer.body).not.toContain(token);
      }
    }
  });
});

describe("HEAD on the card (public endpoint review, N11)", () => {
  it("answers with the status and headers a GET gets, the length included, and no body", async () => {
    const { token } = await openTheLink(harness);
    for (const url of [`${A2A_OPEN_ROUTE_PREFIX}/${token}`, `${A2A_OPEN_ROUTE_PREFIX}/${"z".repeat(43)}`]) {
      const got = await call({ method: "GET", url });
      const head = await call({ method: "HEAD", url });
      expect(head.owned).toBe(true);
      expect(head.status).toBe(got.status);
      expect(head.headers).toEqual(got.headers);
      expect(head.headers["content-length"]).toBe(Buffer.byteLength(got.body));
      expect(head.body).toBe("");
      expect(head.ended).toBe(true);
    }
  });
});
