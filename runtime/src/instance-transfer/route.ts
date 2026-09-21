import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { resolveByteRange, satisfiedContentRange, unsatisfiedContentRange } from "../gateway/easy-http/byte-range.js";
import { LIMITS, ROUTE_PREFIX, TransferError, type TransferRefusalToken } from "./contract.js";
import { logRefusal, observe } from "./observation.js";
import type { InstanceTransferPorts } from "./ports.js";
import { applyReceipt, parseReceipt } from "./receipt.js";
import { readReceiptBody } from "./request-body.js";
import { verifiedRange } from "./source.js";
import type { TransferStore } from "./store.js";

type Bucket = { failures: number; expires: number };
export function createRoute(ports: InstanceTransferPorts, store: TransferStore) {
  const active = new Map<string, number>();
  const buckets = new Map<string, Bucket>();
  const now = ports.now ?? Date.now;
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (!req.url?.startsWith(ROUTE_PREFIX)) {
      return false;
    }
    let peerId: string | undefined;
    const refuse = (reason: TransferRefusalToken, status = 403, charge = false) => {
      if (charge && peerId) {
        const old = buckets.get(peerId);
        buckets.set(peerId, {
          failures: (old && old.expires > now() ? old.failures : 0) + 1,
          expires: old && old.expires > now() ? old.expires : now() + LIMITS.refusalWindowMs,
        });
      }
      logRefusal(reason);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: reason }));
    };
    req.setTimeout(LIMITS.idleMs, () => req.destroy());
    try {
      const match = new RegExp(`^${ROUTE_PREFIX}([a-f0-9]{64})/(manifest|receipt|f/(0|[1-9][0-9]*))$`).exec(req.url);
      let body: Buffer | null = null;
      if (req.method === "POST") {
        if (match?.[2] !== "receipt") {
          refuse("method_not_allowed", 405);
          return true;
        }
        try {
          body = await readReceiptBody(req);
        } catch (error) {
          res.setHeader("connection", "close");
          const reason = error instanceof TransferError ? error.reason : "invalid_receipt";
          refuse(reason, reason === "busy" ? 429 : reason === "interrupted" ? 408 : 413);
          return true;
        }
      }
      const verified = await ports.verifyRequest(req, body);
      if (!verified.ok) {
        refuse("unauthorized", 401, false);
        return true;
      }
      peerId = verified.peerId;
      for (const [key, bucket] of buckets) {
        if (bucket.expires <= now()) {
          buckets.delete(key);
        }
      }
      if ((buckets.get(peerId)?.failures ?? 0) >= LIMITS.refusals) {
        refuse("busy", 429, false);
        return true;
      }
      if (!match) {
        refuse("unknown_set", 403, true);
        return true;
      }
      const [, setId, operation, indexText] = match;
      // The same indexed lookup and refusal for absent and another peer's rows.
      const row = store.get(setId, peerId);
      if (!row || row.direction !== "outbound") {
        refuse("unknown_set", 403, true);
        return true;
      }
      if (!(await ports.mayServe({ peerId, setId, purpose: row.purpose }))) {
        refuse("revoked", 403, true);
        return true;
      }
      if (row.servingRevoked || row.state === "revoked" || row.state === "cancelled") {
        refuse(row.state === "cancelled" ? "cancelled" : "revoked", 403, true);
        return true;
      }
      if (operation !== "receipt" && row.expiresAt <= now()) {
        refuse("expired");
        return true;
      }
      if (operation === "receipt") {
        if (req.method !== "POST") {
          refuse("method_not_allowed", 405, false);
          return true;
        }
        const receipt = parseReceipt(body ?? Buffer.alloc(0), row);
        if (!receipt) {
          refuse("invalid_receipt", 400);
          return true;
        }
        const event = await applyReceipt(store, receipt);
        buckets.delete(peerId);
        if (event) {
          observe(ports, store, setId, event);
        }
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return true;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        refuse("method_not_allowed", 405, false);
        return true;
      }
      if (operation === "manifest") {
        buckets.delete(peerId);
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(row.manifest ?? ""),
        });
        res.end(req.method === "HEAD" ? undefined : row.manifest);
        return true;
      }
      const index = Number(indexText);
      const file = Number.isSafeInteger(index) ? store.files(setId)[index] : undefined;
      if (!file?.pinned || !file.sourceRef) {
        refuse("content_missing", 410);
        return true;
      }
      const range = resolveByteRange(req.headers.range, file.length);
      if (range.kind === "unsatisfiable") {
        res.setHeader("content-range", unsatisfiedContentRange(file.length));
        refuse("range_not_satisfiable", 416);
        return true;
      }
      const etag = `"${file.sha256}"`;
      if (range.kind === "range" && req.headers["if-range"] && req.headers["if-range"] !== etag) {
        refuse("content_changed", 409);
        return true;
      }
      if ((active.get(setId) ?? 0) >= LIMITS.concurrency) {
        res.setHeader("retry-after", "1");
        refuse("busy", 429, false);
        return true;
      }
      active.set(setId, (active.get(setId) ?? 0) + 1);
      try {
        const source = await ports.openSource(file.sourceRef);
        if ("ok" in source) {
          throw new TransferError("content_missing");
        }
        const start = range.kind === "range" ? range.start : 0;
        const end = range.kind === "range" ? range.end : file.length - 1;
        const opened = await verifiedRange(source, file.pinned, start, end);
        try {
          const started = await store.change(setId, (current) => {
            if (current.state !== "offered") {
              return false;
            }
            current.state = "fetching";
          });
          if (started) {
            observe(ports, store, setId, "fetching");
          }
          buckets.delete(peerId);
          res.setTimeout(LIMITS.idleMs, () => res.destroy());
          res.writeHead(range.kind === "range" ? 206 : 200, {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment",
            "cache-control": "no-store",
            "accept-ranges": "bytes",
            etag,
            "content-length": end - start + 1,
            ...(range.kind === "range" ? { "content-range": satisfiedContentRange(start, end, file.length) } : {}),
          });
          if (req.method === "HEAD") {
            res.end();
          } else {
            await pipeline(opened.stream, res, { signal: AbortSignal.timeout(LIMITS.requestMs) });
          }
        } finally {
          opened.stream.destroy();
          await opened.close();
        }
      } catch (error) {
        const reason = error instanceof TransferError ? error.reason : "interrupted";
        if (reason === "content_changed" || reason === "content_missing") {
          await store.changeFile(setId, index, (failed) => {
            if (failed.state === "arrived") {
              return false;
            }
            failed.state = "failed";
            failed.reason = reason;
          });
          observe(ports, store, setId, "fetching");
        }
        refuse(reason, reason === "content_changed" ? 409 : reason === "content_missing" ? 410 : 503);
      } finally {
        const count = (active.get(setId) ?? 1) - 1;
        if (count) {
          active.set(setId, count);
        } else {
          active.delete(setId);
        }
      }
      return true;
    } catch {
      refuse("unavailable", 503);
      return true;
    }
  };
}
