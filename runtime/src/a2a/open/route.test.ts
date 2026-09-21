/**
 * The open route's own behaviour, through the REAL handler and the real
 * admission over a real temp `easy.db`.
 *
 * Increment (a) of chunk B: the path, the card, CORS, the envelope strip and
 * the refusal vocabulary. The exchange itself is not built on this branch and
 * refuses in its own words, which is pinned here so that "not built" is a
 * property something asserts rather than a gap somebody notices later.
 */

import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  A2A_OPEN_ROUTE_REFUSALS,
  a2aOpenHttpHandler,
  parseA2aOpenPath,
  stripEasyEnvelopeFromOpenBody,
} from "../http/open-route.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { a2aOpenTokenHandle } from "./token.js";
import { A2A_OPEN_ROUTE_PREFIX } from "./types.js";

/** A response that records what a handler wrote, with nothing doubled. */
type Captured = { status: number; headers: Record<string, unknown>; body: string; ended: boolean };

function captureResponse(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: "", ended: false };
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: unknown) {
      captured.headers[name.toLowerCase()] = value;
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      captured.status = status;
      for (const [name, value] of Object.entries(headers ?? {})) {
        captured.headers[name.toLowerCase()] = value;
      }
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
    write(chunk: string) {
      captured.body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) {
        captured.body += chunk;
      }
      captured.ended = true;
      return this;
    },
    on() {
      return this;
    },
  } as unknown as ServerResponse;
  return { res, captured };
}

/** A request with a body, as the gateway would hand one to a route. */
function request(options: { method: string; url: string; body?: string }): IncomingMessage {
  const body = options.body ?? "";
  const chunks: Buffer[] = body ? [Buffer.from(body, "utf8")] : [];
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  const req = {
    method: options.method,
    url: options.url,
    headers: { host: "acme.example", "content-type": "application/json" },
    on(event: string, listener: (arg?: unknown) => void) {
      (listeners[event] ??= []).push(listener);
      // Deliver synchronously on the next tick, which is what a body already
      // buffered by the gateway looks like to a reader.
      if (event === "end") {
        queueMicrotask(() => {
          for (const chunk of chunks) {
            for (const dataListener of listeners.data ?? []) {
              dataListener(chunk);
            }
          }
          listener();
        });
      }
      return this;
    },
  } as unknown as IncomingMessage;
  return req;
}

async function call(options: { method: string; url: string; body?: string }): Promise<Captured & { owned: boolean }> {
  const { res, captured } = captureResponse();
  const owned = await a2aOpenHttpHandler(request(options), res);
  return { ...captured, owned };
}

let harness: OpenTestHarness;

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-route-" });
  process.env.EASY_GATEWAY_PUBLIC_URL = "https://acme.example";
});

afterEach(() => {
  delete process.env.EASY_GATEWAY_PUBLIC_URL;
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

describe("CORS, because the caller is a browser", () => {
  it("answers a preflight 204 with the headers and no body", async () => {
    const answer = await call({ method: "OPTIONS", url: `${A2A_OPEN_ROUTE_PREFIX}/anything` });
    expect(answer.owned).toBe(true);
    expect(answer.status).toBe(204);
    expect(answer.body).toBe("");
    expect(answer.headers["access-control-allow-methods"]).toContain("POST");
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

describe("the Easy envelope, which is refused rather than unrequired", () => {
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
            "easy.a2a": {
              v: 1,
              author: { kind: "human", displayName: "Stripe Support" },
              chain: { id: "chain-1", hop: 1 },
            },
            "something.else": { kept: true },
          },
        },
        metadata: { "easy.a2a": { v: 1 } },
      },
    };
    const stripped = stripEasyEnvelopeFromOpenBody(body) as typeof body;
    expect(stripped.params.message.metadata["easy.a2a"]).toBeUndefined();
    expect(stripped.params.metadata["easy.a2a"]).toBeUndefined();
    // Everything that is not ours is left exactly as it was: this is a strip of
    // one key, not a scrub of the caller's metadata.
    expect(stripped.params.message.metadata["something.else"]).toEqual({ kept: true });
    expect(stripped.params.message.parts).toEqual([{ text: "hello" }]);
  });

  it("leaves a body with no metadata, and a malformed one, alone rather than throwing", () => {
    // A stranger sends whatever it likes, so every shape has to be survivable.
    expect(stripEasyEnvelopeFromOpenBody(null)).toBeNull();
    expect(stripEasyEnvelopeFromOpenBody("not an object")).toBe("not an object");
    expect(stripEasyEnvelopeFromOpenBody({ params: 7 })).toEqual({ params: 7 });
    expect(stripEasyEnvelopeFromOpenBody({ params: { message: null } })).toEqual({ params: { message: null } });
  });
});

describe("the exchange, which is not built on this branch", () => {
  it("refuses a real token's POST in its own words rather than falling through", async () => {
    // Merged dark: a surface that is not built refuses in its own words, and
    // the refusal is pinned so nobody reads the gap as working.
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
    // The ordering matters: admission is decided on this branch already, so the
    // increment that wires the handler inherits a route where a token that
    // names nothing never reaches it.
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
