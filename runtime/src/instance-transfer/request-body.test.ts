import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { LIMITS } from "./contract.js";
import { readReceiptBody } from "./request-body.js";

const streams: PassThrough[] = [];
afterEach(() => {
  for (const stream of streams.splice(0)) {
    stream.destroy();
  }
  vi.useRealTimers();
});
function request(length?: string) {
  const stream = new PassThrough();
  streams.push(stream);
  return Object.assign(stream, {
    headers: length === undefined ? {} : { "content-length": length },
  }) as unknown as IncomingMessage;
}
it("refuses an oversized declared receipt before reading any body", async () => {
  const req = request(String(LIMITS.receiptBytes + 1));
  const read = vi.spyOn(req, Symbol.asyncIterator);
  await expect(readReceiptBody(req)).rejects.toMatchObject({ reason: "invalid_receipt" });
  expect(read).not.toHaveBeenCalled();
});
it("bounds a chunked receipt without a content length", async () => {
  const req = request();
  const result = readReceiptBody(req);
  streams.at(-1)!.end(Buffer.alloc(LIMITS.receiptBytes + 1));
  await expect(result).rejects.toThrow("json_limit");
});
it("caps concurrent unauthenticated reads and releases every slot", async () => {
  const waiting = Array.from({ length: LIMITS.preAuthReads }, () => readReceiptBody(request()));
  await expect(readReceiptBody(request())).rejects.toMatchObject({ reason: "busy" });
  for (const stream of streams) {
    stream.end("{}");
  }
  await Promise.all(waiting);
  const next = readReceiptBody(request());
  streams.at(-1)!.end("{}");
  expect((await next).toString()).toBe("{}");
});
it("enforces a total deadline even when bytes continue arriving", async () => {
  vi.useFakeTimers();
  const req = request();
  let settled = false;
  const result = readReceiptBody(req)
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  for (let i = 0; i < 4; i++) {
    streams[0].write(" ");
    await vi.advanceTimersByTimeAsync(LIMITS.receiptReadMs / 4);
  }
  expect(settled).toBe(true);
  expect(await result).toMatchObject({ reason: "interrupted" });
  expect(req.destroyed).toBe(true);
});
