import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV,
  INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV,
  LIMITS,
} from "./contract.js";
import { Partials } from "./partials.js";
import { accept, offer, pair, PURPOSE, signed, testPeer, type TestPeer } from "./transfer.test-helpers.js";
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
  const offers: Array<Awaited<ReturnType<typeof offer>>> = [];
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
  const peers: TestPeer[] = [];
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

it("honours operator env overrides for per-peer and global concurrency caps and ignores invalid values", async () => {
  const previousPeer = process.env[INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV];
  const previousGlobal = process.env[INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV];
  try {
    // Raising per-peer concurrency above the default lets one peer hold more concurrent serves across sets.
    process.env[INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV] = "10";
    delete process.env[INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV];
    const raised = await setup();
    const sets = [
      await offer(raised.a, raised.b, { f0: "bytes" }),
      await offer(raised.a, raised.b, { f1: "bytes" }),
      await offer(raised.a, raised.b, { f2: "bytes" }),
    ];
    let releaseRaised: () => void = () => {};
    const raisedGate = new Promise<void>((resolve) => {
      releaseRaised = resolve;
    });
    let enteredRaised = 0;
    const openRaised = raised.a.ports.openSource.bind(raised.a.ports);
    raised.a.ports.openSource = async (ref) => {
      enteredRaised++;
      await raisedGate;
      return openRaised(ref);
    };
    const raisedRequests = Array.from({ length: 10 }, (_, index) => {
      const target = sets[Math.floor(index / LIMITS.concurrency)];
      return signed(raised.b, raised.a, target.manifestUrl.replace("manifest", "f/0"));
    });
    try {
      await vi.waitFor(() => expect(enteredRaised).toBe(10));
      const eleventh = await signed(raised.b, raised.a, sets[2].manifestUrl.replace("manifest", "f/0"));
      expect(eleventh.status).toBe(429);
      expect(await eleventh.json()).toEqual({ error: "busy" });
    } finally {
      releaseRaised();
      for (const response of await Promise.all(raisedRequests)) {
        await response.body?.cancel();
      }
    }

    // Adjusting global concurrency via env caps total serves across distinct peers.
    delete process.env[INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV];
    process.env[INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV] = "2";
    const hmacBytes = randomBytes(32);
    const addresses = new Map<string, string>();
    const sender = await testPeer("sender-env", hmacBytes, addresses);
    const peerA = await testPeer("peer-env-a", hmacBytes, addresses);
    const peerB = await testPeer("peer-env-b", hmacBytes, addresses);
    const peerC = await testPeer("peer-env-c", hmacBytes, addresses);
    cleanups.push(
      () => sender.close(),
      () => peerA.close(),
      () => peerB.close(),
      () => peerC.close(),
    );
    const offerA = await offer(sender, peerA, { a: "bytes" });
    const offerB = await offer(sender, peerB, { b: "bytes" });
    const offerC = await offer(sender, peerC, { c: "bytes" });
    let releaseGlobal: () => void = () => {};
    const globalGate = new Promise<void>((resolve) => {
      releaseGlobal = resolve;
    });
    let enteredGlobal = 0;
    const openGlobal = sender.ports.openSource.bind(sender.ports);
    sender.ports.openSource = async (ref) => {
      enteredGlobal++;
      await globalGate;
      return openGlobal(ref);
    };
    const globalRequests = [
      signed(peerA, sender, offerA.manifestUrl.replace("manifest", "f/0")),
      signed(peerB, sender, offerB.manifestUrl.replace("manifest", "f/0")),
    ];
    try {
      await vi.waitFor(() => expect(enteredGlobal).toBe(2));
      const third = await signed(peerC, sender, offerC.manifestUrl.replace("manifest", "f/0"));
      expect(third.status).toBe(429);
      expect(await third.json()).toEqual({ error: "busy" });
    } finally {
      releaseGlobal();
      for (const response of await Promise.all(globalRequests)) {
        await response.body?.cancel();
      }
    }

    // Invalid / non-positive env values fall back safely to defaults (never locking out transfers).
    process.env[INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV] = "0";
    process.env[INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV] = "not-a-number";
    const fallback = await setup();
    const fallbackOffer = await offer(fallback.a, fallback.b, { ok: "bytes" });
    const res = await signed(fallback.b, fallback.a, fallbackOffer.manifestUrl.replace("manifest", "f/0"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("bytes");
  } finally {
    if (previousPeer === undefined) {
      delete process.env[INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV];
    } else {
      process.env[INSTANCE_TRANSFER_PEER_CONCURRENCY_ENV] = previousPeer;
    }
    if (previousGlobal === undefined) {
      delete process.env[INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV];
    } else {
      process.env[INSTANCE_TRANSFER_GLOBAL_CONCURRENCY_ENV] = previousGlobal;
    }
  }
});

it("delivers three slow sets from one peer past five busy touches under the per-peer concurrency cap", async () => {
  const { a, b } = await setup();
  const makeFiles = (prefix: string) =>
    Object.fromEntries(Array.from({ length: LIMITS.concurrency }, (_, i) => [`${prefix}-${i}.txt`, `${prefix}-${i}`]));
  const set1 = await offer(a, b, makeFiles("s1"));
  const set2 = await offer(a, b, makeFiles("s2"));
  const set3 = await offer(a, b, makeFiles("s3"));

  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  const open = a.ports.openSource.bind(a.ports);
  a.ports.openSource = async (ref) => {
    if (ref.startsWith("s1-") || ref.startsWith("s2-")) {
      held++;
      await gate;
    }
    return open(ref);
  };

  try {
    await b.component.accept({ fromPeerId: a.id, offer: set1, purpose: PURPOSE, destination: b.destination });
    await b.component.accept({ fromPeerId: a.id, offer: set2, purpose: PURPOSE, destination: b.destination });
    await vi.waitFor(() => expect(held).toBe(LIMITS.peerConcurrency), { timeout: 10_000 });

    await b.component.accept({ fromPeerId: a.id, offer: set3, purpose: PURPOSE, destination: b.destination });
    await vi.waitFor(
      () => {
        const status = b.component.status(set3.setId);
        expect(status?.state).toBe("offered");
        expect(status?.files).toHaveLength(LIMITS.concurrency);
        expect(status?.files.every((file) => file.reason === "busy")).toBe(true);
      },
      { timeout: 10_000 },
    );

    const extraTouches = LIMITS.attempts + 2;
    for (let i = 0; i < extraTouches; i++) {
      b.advance();
      await b.component.touch();
      expect(b.component.status(set3.setId)?.state).toBe("offered");
    }
    const set3FileRequests = a.requests.filter((r) => r.path.includes(`${set3.setId}/f/`)).length;
    expect(set3FileRequests).toBeGreaterThanOrEqual((extraTouches + 1) * LIMITS.concurrency);
  } finally {
    release();
  }

  await vi.waitFor(
    () => {
      expect(b.component.status(set1.setId)?.state).toBe("arrived");
      expect(b.component.status(set2.setId)?.state).toBe("arrived");
    },
    { timeout: 10_000 },
  );
  b.advance();
  await b.component.touch();

  for (const [prefix, set] of [
    ["s1", set1],
    ["s2", set2],
    ["s3", set3],
  ] as const) {
    expect(b.component.status(set.setId)).toMatchObject({
      state: "arrived",
      filesDone: LIMITS.concurrency,
      filesFailed: 0,
      receipt: "confirmed",
    });
    for (let i = 0; i < LIMITS.concurrency; i++) {
      expect(await fsp.readFile(path.join(b.destination, `${prefix}-${i}.txt`), "utf8")).toBe(`${prefix}-${i}`);
    }
  }
});

it("still expires a set when the sender answers busy past the offer TTL", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  a.onRequest = (req, res) => {
    if (!req.url?.includes("/f/")) {
      return false;
    }
    res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
    res.end('{"error":"busy"}');
    return true;
  };
  await accept(b, a, value);
  for (let i = 0; i < LIMITS.attempts + 1; i++) {
    b.advance();
    await b.component.touch();
    expect(b.component.status(value.setId)?.state).toBe("offered");
  }
  b.advance(LIMITS.ttlMs + 1);
  await b.component.touch();
  expect(b.component.status(value.setId)).toMatchObject({
    state: "failed",
    reason: "expired",
    filesFailed: 1,
  });
});

it("ends a pass at the sender's first busy answer instead of asking for every remaining file", async () => {
  const { a, b } = await setup();
  const fileCount = LIMITS.concurrency * 5;
  const value = await offer(
    a,
    b,
    Object.fromEntries(Array.from({ length: fileCount }, (_, i) => [`f-${i}.txt`, `f-${i}`])),
  );
  let busy = true;
  a.onRequest = (req, res) => {
    if (!busy || !req.url?.includes("/f/")) {
      return false;
    }
    res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
    res.end('{"error":"busy"}');
    return true;
  };
  const fileRequests = () => a.requests.filter((r) => r.path.includes(`${value.setId}/f/`)).length;

  await accept(b, a, value);
  expect(b.component.status(value.setId)?.state).toBe("offered");
  // Only the workers already asking when the first busy answer came back.
  expect(fileRequests()).toBeLessThanOrEqual(LIMITS.concurrency);

  for (let pass = 2; pass <= 3; pass++) {
    b.advance();
    await b.component.touch();
    expect(b.component.status(value.setId)?.state).toBe("offered");
    expect(fileRequests()).toBeLessThanOrEqual(pass * LIMITS.concurrency);
  }

  busy = false;
  b.advance();
  await b.component.touch();
  expect(b.component.status(value.setId)).toMatchObject({ state: "arrived", filesDone: fileCount, filesFailed: 0 });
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
