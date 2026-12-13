import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LIMITS } from "./contract.js";
import { Partials } from "./partials.js";
import { accept, offer, pair, PURPOSE, signed, testPeer } from "./transfer.test-helpers.js";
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

it("caps serving concurrency per peer across multiple sets without charging the refusal bucket", async () => {
  const { a, b } = await setup();
  const setsNeeded = Math.ceil(LIMITS.peerConcurrency / LIMITS.concurrency) + 1;
  const offers = [];
  for (let i = 0; i < setsNeeded; i++) {
    offers.push(await offer(a, b, { [`file-${i}`]: "bytes" }));
  }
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
  const requests = Array.from({ length: LIMITS.peerConcurrency }, (_, index) => {
    const target = offers[Math.floor(index / LIMITS.concurrency)];
    return signed(b, a, target.manifestUrl.replace("manifest", "f/0"));
  });
  try {
    await vi.waitFor(() => expect(entered).toBe(LIMITS.peerConcurrency));
    // A fresh set for the same peer is under its per-set cap (0 < 4) but hits the per-peer cap.
    const extraSet = offers.at(-1)!;
    const busy = await signed(b, a, extraSet.manifestUrl.replace("manifest", "f/0"));
    expect(busy.status).toBe(429);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect(await busy.json()).toEqual({ error: "busy" });
  } finally {
    release();
    for (const response of await Promise.all(requests)) {
      await response.body?.cancel();
    }
  }
  // Once the in-flight serves finish, the per-peer counter is back to zero.
  const after = await signed(b, a, offers.at(-1)!.manifestUrl.replace("manifest", "f/0"));
  expect(after.status).toBe(200);
  expect(await after.text()).toBe("bytes");
});

it("caps serving concurrency globally across multiple peers and releases slots cleanly", async () => {
  const hmacBytes = randomBytes(32);
  const addresses = new Map<string, string>();
  const sender = await testPeer("sender", hmacBytes, addresses);
  cleanups.push(() => sender.close());
  const peersNeeded = Math.ceil(LIMITS.globalConcurrency / LIMITS.peerConcurrency) + 1;
  const peers = [];
  for (let i = 0; i < peersNeeded; i++) {
    const peer = await testPeer(`peer-${i}`, hmacBytes, addresses);
    cleanups.push(() => peer.close());
    peers.push(peer);
  }
  const setsPerPeer = Math.ceil(LIMITS.peerConcurrency / LIMITS.concurrency);
  const peerOffers = await Promise.all(
    peers.map(async (peer, peerIndex) => {
      const list = [];
      for (let s = 0; s < setsPerPeer; s++) {
        list.push(await offer(sender, peer, { [`p${peerIndex}-s${s}`]: "bytes" }));
      }
      return list;
    }),
  );

  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = 0;
  const open = sender.ports.openSource.bind(sender.ports);
  sender.ports.openSource = async (ref) => {
    entered++;
    await gate;
    return open(ref);
  };

  const requests = Array.from({ length: LIMITS.globalConcurrency }, (_, index) => {
    const peerIndex = Math.floor(index / LIMITS.peerConcurrency);
    const inPeer = index % LIMITS.peerConcurrency;
    const setIndex = Math.floor(inPeer / LIMITS.concurrency);
    const target = peerOffers[peerIndex][setIndex];
    return signed(peers[peerIndex], sender, target.manifestUrl.replace("manifest", "f/0"));
  });

  const extraPeer = peers.at(-1)!;
  const extraUrl = peerOffers.at(-1)![0].manifestUrl.replace("manifest", "f/0");
  try {
    await vi.waitFor(() => expect(entered).toBe(LIMITS.globalConcurrency), { timeout: 10_000 });
    // A brand-new peer with zero active serves hits the global concurrency cap.
    const busy = await signed(extraPeer, sender, extraUrl);
    expect(busy.status).toBe(429);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect(await busy.json()).toEqual({ error: "busy" });
  } finally {
    release();
    for (const response of await Promise.all(requests)) {
      await response.body?.cancel();
    }
  }
  // Once in-flight serves finish, the previously refused peer succeeds cleanly.
  const after = await signed(extraPeer, sender, extraUrl);
  expect(after.status).toBe(200);
  expect(await after.text()).toBe("bytes");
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
