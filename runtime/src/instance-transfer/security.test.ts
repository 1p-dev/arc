import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerLogTransport, setLoggerOverride } from "../logging/logger.js";
import { LIMITS, ROUTE_PREFIX } from "./contract.js";
import { accept, offer, pair, PURPOSE, signed } from "./transfer.test-helpers.js";
import { digest } from "./validation.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  vi.restoreAllMocks();
  setLoggerOverride(null);
});
async function setup() {
  const p = await pair();
  cleanups.push(() => p.close());
  return p;
}
describe("transfer authority and integrity", () => {
  it("authenticates before any set lookup", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "bytes" });
    a.ports.verifyRequest = async () => ({ ok: false });
    const prepare = vi.spyOn(a.db, "prepare");
    const response = await signed(b, a, value.manifestUrl);
    expect(response.status).toBe(401);
    expect(prepare).not.toHaveBeenCalled();
  });
  it("unknown and another peer's sets have identical replies and limiter cost", async () => {
    const { a, b } = await setup();
    await fsp.writeFile(path.join(a.sources, "file"), "bytes");
    const foreign = await a.component.offer({
      toPeerId: "third",
      purpose: PURPOSE,
      files: [{ sourceRef: "file", relativePath: "file" }],
    });
    if (!foreign.ok) {
      throw new Error("offer_failed");
    }
    const unknown = `https://${a.id}.example${ROUTE_PREFIX}${"f".repeat(64)}/manifest`;
    const results: Array<Array<{ status: number; text: string; length: string | null }>> = [];
    for (const url of [unknown, foreign.offer.manifestUrl]) {
      a.advance();
      const replies = [];
      for (let i = 0; i <= LIMITS.refusals; i++) {
        const response = await signed(b, a, url);
        replies.push({
          status: response.status,
          text: await response.text(),
          length: response.headers.get("content-length"),
        });
      }
      results.push(replies);
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[0].at(-1)?.status).toBe(429);
    expect(results[0][0].text).toBe('{"error":"unknown_set"}');
  });
  it("rechecks authority on resumed ranges and refuses expired and revoked sets", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "0123456789" });
    const url = value.manifestUrl.replace("manifest", "f/0");
    const first = await signed(b, a, url, "GET", undefined, { range: "bytes=0-3" });
    expect(first.status).toBe(206);
    expect(await first.text()).toBe("0123");
    a.allowed = false;
    const denied = await signed(b, a, url, "GET", undefined, { range: "bytes=4-" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "revoked" });
    a.allowed = true;
    a.advance(LIMITS.ttlMs + 1);
    expect((await signed(b, a, url)).status).toBe(403);
    await a.component.revoke({ peerId: b.id });
    expect(a.component.status(value.setId)?.state).toBe("revoked");
  });
  it("cuts a file response still streaming when its set is revoked or cancelled", async () => {
    for (const stop of ["revoke", "cancel"] as const) {
      const { a, b } = await setup();
      // Far more than the socket buffers hold, so the response is still streaming when the set stops.
      const bytes = Buffer.alloc(64 * 1024 * 1024, 5);
      const value = await offer(a, b, { big: bytes });
      const url = value.manifestUrl.replace("manifest", "f/0");
      const response = await signed(b, a, url);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      let received = first.value?.length ?? 0;
      if (stop === "revoke") {
        await a.component.revoke({ peerId: b.id });
      } else {
        await a.component.cancel(value.setId);
      }
      const drained = (async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) {
            return received;
          }
          received += next.value.length;
        }
      })();
      await expect(drained).rejects.toThrow();
      expect(received).toBeLessThan(bytes.length);
      const again = await signed(b, a, url, "GET", undefined, { range: `bytes=${received}-` });
      expect(again.status).toBe(403);
      expect(await again.json()).toEqual({ error: stop === "revoke" ? "revoked" : "cancelled" });
    }
  });
  it("supports HEAD and suffix ranges and never widens a mismatching If-Range", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "0123456789" });
    const url = value.manifestUrl.replace("manifest", "f/0");
    const head = await signed(b, a, url, "HEAD", undefined, { range: "bytes=-3" });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await head.text()).toBe("");
    const suffix = await signed(b, a, url, "GET", undefined, { range: "bytes=-3" });
    expect(await suffix.text()).toBe("789");
    const wrong = await signed(b, a, url, "GET", undefined, {
      range: "bytes=3-",
      "if-range": '"wrong"',
    });
    expect(wrong.status).toBe(409);
    await wrong.body?.cancel();
    const invalid = await signed(b, a, url, "GET", undefined, { range: "bytes=-" });
    expect(invalid.status).toBe(416);
    await invalid.body?.cancel();
  });
  it("refuses a manifest escaping the destination before lookup or admission", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "bytes" });
    const bytes = Buffer.from(
      JSON.stringify({
        v: 1,
        setId: value.setId,
        files: [
          {
            relativePath: "../escape",
            length: 5,
            sha256: digest("bytes"),
            mediaType: "text/plain",
          },
        ],
      }),
    );
    const lookup = vi.fn(async () => null);
    b.ports.findExisting = lookup;
    a.onRequest = (req, res) => {
      if (!req.url?.endsWith("/manifest")) {
        return false;
      }
      res.writeHead(200, { "content-length": bytes.length });
      res.end(bytes);
      return true;
    };
    const status = await accept(b, a, { ...value, manifestSha256: digest(bytes) });
    expect(status.state).toBe("failed");
    expect(status.reason).toBe("invalid_manifest");
    expect(b.admissions).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(a.requests.some((r) => r.path.includes("/f/"))).toBe(false);
  });
  it.each(["full_response", "wrong_range", "oversized", "wrong_hash"])(
    "rejects corrupt transport %s before publication",
    async (fault) => {
      const { a, b } = await setup();
      const value = await offer(a, b, { file: "bytes" });
      a.onRequest = (req, res) => {
        if (!req.url?.includes("/f/")) {
          return false;
        }
        const bytes = fault === "oversized" ? "bytes-extra" : fault === "wrong_hash" ? "wrong" : "bytes";
        res.writeHead(fault === "full_response" ? 200 : 206, {
          "content-length": bytes.length,
          "content-range": fault === "wrong_range" ? "bytes 1-4/5" : "bytes 0-4/5",
          etag: `"${digest("bytes")}"`,
        });
        res.end(bytes);
        return true;
      };
      const status = await accept(b, a, value);
      expect(status.state).toBe("failed");
      expect(await fsp.readdir(b.destination)).toEqual([]);
      expect(await fsp.readdir(b.tempRoot)).toEqual([]);
    },
  );
  it("does not follow a planted partial symlink", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "bytes" });
    const outside = path.join(b.root, "private");
    await fsp.writeFile(outside, "untouched");
    await fsp.symlink(outside, path.join(b.tempRoot, `xfer-${digest(b.id)}-${value.setId}-0.part`));
    expect((await accept(b, a, value)).state).toBe("arrived");
    expect(await fsp.readFile(outside, "utf8")).toBe("untouched");
  });
  it("bounds retries and never needs a timer to restart work", async () => {
    const { a, b } = await setup();
    const value = await offer(a, b, { file: "bytes" });
    a.onRequest = (req, res) => {
      if (!req.url?.includes("/f/")) {
        return false;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"error":"interrupted"}');
      return true;
    };
    await accept(b, a, value);
    for (let i = 1; i < LIMITS.attempts; i++) {
      b.advance();
      await b.component.touch();
    }
    expect(b.component.status(value.setId)?.state).toBe("failed");
    const count = a.requests.filter((r) => r.path.includes("/f/")).length;
    expect(count).toBe(LIMITS.attempts);
    b.advance();
    await b.component.touch();
    expect(a.requests.filter((r) => r.path.includes("/f/"))).toHaveLength(count);
  });
  it("does not emit peer filenames or caught errors through events or the real log transport", async () => {
    const { a, b } = await setup();
    const marker = "UNTRUSTED_PRIVATE_MARKER";
    const logs: unknown[] = [];
    setLoggerOverride({ level: "info", file: path.join(b.root, "test.log") });
    const unregister = registerLogTransport((record) => logs.push(record));
    cleanups.push(async () => unregister());
    const value = await offer(a, b, { [marker]: "bytes" });
    b.ports.publish = async () => {
      throw new Error(`${marker}/private/path`);
    };
    await accept(b, a, value);
    for (let i = 1; i < LIMITS.attempts; i++) {
      b.advance();
      await b.component.touch();
    }
    expect(JSON.stringify(logs)).toContain("instance_transfer_"); // Positive control: this seam really sees logs.
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(JSON.stringify(b.events)).not.toContain(marker);
    const response = await signed(b, a, value.manifestUrl.replace("manifest", "f/999"));
    expect(await response.text()).not.toContain(marker);
  });
});

it("keeps peer-chosen names out of events even after successful publication", async () => {
  const p = await setup();
  const name = "UNTRUSTED_FILE_NAME";
  const value = await offer(p.a, p.b, { [name]: "bytes" });
  const status = await accept(p.b, p.a, value);
  expect(status.files[0].publishedRef).toBe(name);
  expect(JSON.stringify(p.a.events)).not.toContain(name);
  expect(JSON.stringify(p.b.events)).not.toContain(name);
});
