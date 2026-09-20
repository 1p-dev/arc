/**
 * Read a peer's request body under a cap, and still be able to answer.
 *
 * WHY NOT `infra/http-body.ts`. `readRequestBodyWithLimit` is the runtime's own
 * bounded reader and it calls `req.destroy()` on overflow, which tears down the
 * socket the RESPONSE is going out on. That is exactly the defect 01 shipped
 * and fixed on the pairing route: the 413 was queued behind a destroy that was
 * not, so the caller saw an empty status line and `SocketError: other side
 * closed` -- the limit worked and the answer did not exist. The shared reader is
 * right for a route whose caller is a local service; it is wrong for one whose
 * whole job is to refuse strangers legibly.
 *
 * SO: STOP READING, DO NOT DESTROY. The incoming stream is paused, the promise
 * resolves with the overflow, the handler writes its refusal, and `res.end()`
 * closes the connection with the reply on it.
 *
 * WHY NOT IMPORTED FROM 01's ROUTE. Its reader is module-private and that file
 * is being edited by another lane this round. This is the same shape in a
 * module both routes can converge onto later; it is named in the handoff.
 *
 * THE DECLARED LENGTH IS CHECKED FIRST, which costs nothing and means an
 * oversized body is refused before a byte of it is read.
 */

import type { IncomingMessage } from "node:http";

export type A2aBodyRead = { ok: true; body: Buffer } | { ok: false; reason: "too_large" | "aborted" };

function declaredLength(req: IncomingMessage): number | null {
  const header = req.headers["content-length"];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export async function readA2aRequestBody(req: IncomingMessage, maxBytes: number): Promise<A2aBodyRead> {
  const declared = declaredLength(req);
  if (declared !== null && declared > maxBytes) {
    req.pause();
    return { ok: false, reason: "too_large" };
  }
  return await new Promise<A2aBodyRead>((resolve) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const settle = (result: A2aBodyRead): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        settle({ ok: false, reason: "too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle({ ok: true, body: Buffer.concat(chunks) }));
    req.on("error", () => settle({ ok: false, reason: "aborted" }));
    req.on("aborted", () => settle({ ok: false, reason: "aborted" }));
  });
}
