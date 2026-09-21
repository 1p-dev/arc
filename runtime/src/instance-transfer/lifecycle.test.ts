import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LIMITS } from "./contract.js";
import { Partials } from "./partials.js";
import { accept, offer, pair, PURPOSE, signed } from "./transfer.test-helpers.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});
async function setup() {
  const p = await pair();
  cleanups.push(() => p.close());
  return p;
}
it("caps serving concurrency per set", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = 0;
  const open = a.ports.openSource.bind(a.ports);
  a.ports.openSource = async (ref) => {
    entered++;
    await gate;
    return open(ref);
  };
  const requests = Array.from({ length: LIMITS.concurrency }, () =>
    signed(b, a, value.manifestUrl.replace("manifest", "f/0")),
  );
  try {
    await vi.waitFor(() => expect(entered).toBe(LIMITS.concurrency));
    const busy = await signed(b, a, value.manifestUrl.replace("manifest", "f/0"));
    expect(busy.status).toBe(429);
    expect(await busy.json()).toEqual({ error: "busy" });
  } finally {
    release();
    for (const response of await Promise.all(requests)) {
      await response.body?.cancel();
    }
  }
});
it("preserves completed transfers when cancellation is requested later", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: randomBytes(LIMITS.chunkBytes * 8) });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const publish = b.ports.publish.bind(b.ports);
  b.ports.publish = async (p) => {
    entered = true;
    await gate;
    return publish(p);
  };
  await b.component.accept({ fromPeerId: a.id, offer: value, purpose: PURPOSE, destination: b.destination });
  await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
  release();
  await b.component.touch();
  const count = b.events.length;
  await b.component.cancel(value.setId);
  expect(b.component.status(value.setId)?.state).toBe("arrived");
  expect(b.events).toHaveLength(count);
  expect(b.released).toBe(1);
  expect(await fsp.readdir(b.tempRoot)).toEqual([]);
});
it("shares partial locks across component instances and reaps only stale owned files", async () => {
  const { b } = await setup();
  const first = new Partials(b.id, b.tempRoot);
  const second = new Partials(b.id, b.tempRoot);
  const id = "a".repeat(64);
  const file = first.path(id, 0);
  const release = first.claim(file);
  expect(release).not.toBeNull();
  expect(second.claim(file)).toBeNull();
  release?.();
  const next = second.claim(file);
  expect(next).not.toBeNull();
  next?.();
  await fsp.writeFile(file, "partial");
  const unrelated = path.join(b.tempRoot, "user-file");
  await fsp.writeFile(unrelated, "keep");
  const future = Date.now() + LIMITS.stalePartialMs + 1000;
  await first.reap(future, new Set([id]));
  expect(await fsp.readFile(file, "utf8")).toBe("partial");
  await first.reap(Number.NaN, new Set());
  expect(await fsp.readFile(file, "utf8")).toBe("partial");
  await first.reap(future, new Set());
  expect(await fsp.readdir(b.tempRoot)).toEqual(["user-file"]);
});
it("stops receipt retries at their budget", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  a.onRequest = (req, res) => {
    if (!req.url?.endsWith("/receipt")) {
      return false;
    }
    res.writeHead(503);
    res.end();
    return true;
  };
  await accept(b, a, value);
  for (let i = 1; i < LIMITS.attempts; i++) {
    b.advance();
    await b.component.touch();
  }
  expect(b.component.status(value.setId)?.receipt).toBe("stopped");
  expect(a.component.status(value.setId)?.state).toBe("fetching");
  const attempts = a.requests.filter((r) => r.path.endsWith("/receipt")).length;
  b.advance();
  await b.component.touch();
  expect(a.requests.filter((r) => r.path.endsWith("/receipt"))).toHaveLength(attempts);
});

it("cancels a streaming response and removes its partial", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: randomBytes(LIMITS.chunkBytes * 8) });
  b.intercept = async (response, url, init) => {
    if (!url.includes("/f/") || !response.body) {
      return response;
    }
    const reader = response.body.getReader();
    let first = true;
    return new Response(
      new ReadableStream({
        async pull(controller) {
          if (first) {
            first = false;
            const piece = await reader.read();
            if (piece.done) {
              controller.close();
            } else {
              controller.enqueue(piece.value);
            }
            return;
          }
          await new Promise<void>((resolve) => {
            if (init.signal.aborted) {
              resolve();
            } else {
              init.signal.addEventListener("abort", () => resolve(), { once: true });
            }
          });
          controller.close();
        },
        async cancel() {
          await reader.cancel().catch(() => {});
        },
      }),
      { status: response.status, headers: response.headers },
    );
  };
  await b.component.accept({ fromPeerId: a.id, offer: value, purpose: PURPOSE, destination: b.destination });
  await vi.waitFor(async () => {
    const files = await fsp.readdir(b.tempRoot);
    const sizes = await Promise.all(files.map(async (name) => (await fsp.stat(path.join(b.tempRoot, name))).size));
    expect(sizes.some((size) => size > 0)).toBe(true);
  });
  await b.component.cancel(value.setId);
  expect(b.component.status(value.setId)?.state).toBe("cancelled");
  expect(b.released).toBe(1);
  expect(await fsp.readdir(b.tempRoot)).toEqual([]);
  expect(await fsp.readdir(b.destination)).toEqual([]);
});

it("records publication that commits while cancellation is in flight", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const publish = b.ports.publish.bind(b.ports);
  b.ports.publish = async (p) => {
    entered = true;
    await gate;
    return publish(p);
  };
  await b.component.accept({ fromPeerId: a.id, offer: value, purpose: PURPOSE, destination: b.destination });
  await vi.waitFor(() => expect(entered).toBe(true));
  const cancelled = b.component.cancel(value.setId);
  await vi.waitFor(() => expect(b.component.status(value.setId)?.state).toBe("cancelled"));
  release();
  await cancelled;
  expect(b.component.status(value.setId)?.files[0]).toMatchObject({ state: "arrived", publishedRef: "file" });
  expect(await fsp.readFile(path.join(b.destination, "file"), "utf8")).toBe("bytes");
});

it("revocation stops serving without erasing a confirmed arrival", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  await accept(b, a, value);
  await a.component.revoke({ purpose: PURPOSE });
  expect(a.component.status(value.setId)?.state).toBe("arrived");
  const response = await signed(b, a, value.manifestUrl);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "revoked" });
});
