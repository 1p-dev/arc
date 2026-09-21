/**
 * One refusal, two channels, one token.
 *
 * THE HEADER EXISTS BECAUSE A `HEAD` HAS NO BODY. HTTP forbids one, so the
 * refusal body every A2A surface writes is dropped by our own server whenever
 * the request was a HEAD, and a receiver confirming a file's length before it
 * commits was left with a bare status -- seven different 403s on the content
 * route among them. This pins the property that makes the header worth having:
 * whatever a surface puts in the body, it puts the SAME token on the header,
 * and nothing more.
 *
 * `content-route.admission.test.ts`, `protocol-route.test.ts` and
 * `pairing-route.test.ts` drive their own surfaces over real sockets; this is
 * the writer both of the first two share, driven directly, plus the one case
 * that cannot be written anywhere else -- a refusal to a real HEAD, where the
 * body is gone and the header is all there is.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A2A_REFUSAL_HEADER } from "../../canon/wire-headers.js";
import { a2aRefusalBody, refuseA2aRequest } from "./refusals.js";

let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const reason = new URL(request.url ?? "/", "http://localhost").searchParams.get("reason") ?? "no_grant";
    refuseA2aRequest(response, { status: 403, reason, stage: "test" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("every HTTP refusal carries its token twice", () => {
  it("puts the body's token on the header, and nothing else with it", async () => {
    for (const reason of ["unknown_content_grant", "content_grant_revoked", "grant_pending", "no_grant"]) {
      const response = await fetch(`${origin}/?reason=${reason}`, { redirect: "manual" });
      expect(response.status).toBe(403);
      expect(response.headers.get(A2A_REFUSAL_HEADER)).toBe(reason);
      expect(await response.text()).toBe(a2aRefusalBody(reason));
    }
  });

  it("is the only thing left when the request was a HEAD", async () => {
    // The case the header was added for. The body is written exactly as it is
    // for a GET and Node must not send it, so a caller that cannot see a body
    // still learns which of the 403s this was.
    const response = await fetch(`${origin}/?reason=content_grant_revoked`, {
      method: "HEAD",
      redirect: "manual",
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
    expect(response.headers.get(A2A_REFUSAL_HEADER)).toBe("content_grant_revoked");
  });

  it("says no more on the header than in the body", async () => {
    // The hop bound is the one extra fact a refusal body may carry, and it is
    // the body's. Putting it on the header would be a second place to read a
    // number from, and a second place to forget to redact one.
    const response = await fetch(`${origin}/?reason=hop_limit_exceeded`, { redirect: "manual" });
    expect(response.headers.get(A2A_REFUSAL_HEADER)).toBe("hop_limit_exceeded");
    const header = response.headers.get(A2A_REFUSAL_HEADER) ?? "";
    expect(header).not.toContain(" ");
    expect(header).not.toContain("{");
  });
});
