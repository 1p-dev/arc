import fsp from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LIMITS } from "./contract.js";
import { TransferStore } from "./store.js";
import { accept, offer, pair, PURPOSE, signed } from "./transfer.test-helpers.js";
import { digest } from "./validation.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});
async function setup() {
  const p = await pair();
  cleanups.push(() => p.close());
  return p;
}

it("discards every unchecked manifest field before rows, status and events over real sockets", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  const marker = "UNTRUSTED_EXTRA_FIELD";
  const manifest = Buffer.from(
    JSON.stringify({
      v: 1,
      setId: value.setId,
      files: [
        {
          relativePath: "file",
          length: 5,
          sha256: digest("bytes"),
          mediaType: "text/plain",
          reason: marker,
          outcome: marker,
          publishedRef: marker,
          sourceRef: marker,
          pinned: { inode: marker },
          state: "arrived",
          bytesDone: 500,
        },
      ],
    }),
  );
  a.onRequest = (req, res) => {
    if (!req.url?.endsWith("manifest")) {
      return false;
    }
    res.end(manifest);
    return true;
  };
  b.full = true;
  const status = await accept(b, a, { ...value, manifestSha256: digest(manifest) });
  expect(status.state).toBe("failed");
  expect(status.files[0]).toEqual({ index: 0, state: "failed", bytesDone: 0, reason: "storage_refused" });
  const file = new TransferStore(b.db).files(value.setId)[0];
  expect(file.sourceRef).toBeUndefined();
  expect(file.pinned).toBeUndefined();
  expect(JSON.stringify([status, b.events, file])).not.toContain(marker);
});
it("rejects an oversized declared POST before authentication over real HTTP", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  const verify = vi.fn(a.ports.verifyRequest.bind(a.ports));
  a.ports.verifyRequest = verify;
  let url = "";
  // The helper exposes its real address through a signed request's interception.
  a.onRequest = (req) => {
    url = `http://127.0.0.1:${req.socket.localPort}`;
    return false;
  };
  await (await signed(b, a, value.manifestUrl)).body?.cancel();
  verify.mockClear();
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      `${url}${new URL(value.manifestUrl).pathname.replace("manifest", "receipt")}`,
      { method: "POST", headers: { "content-length": LIMITS.receiptBytes + 1 } },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      },
    );
    req.on("error", reject);
    req.flushHeaders();
  });
  expect(status).toBe(413);
  expect(verify).not.toHaveBeenCalled();
});
it("reports parked file retries and pending receipt retries with durable retryAt", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  a.onRequest = (req, res) => {
    if (!req.url?.includes("/f/")) {
      return false;
    }
    res.writeHead(503);
    res.end('{"error":"interrupted"}');
    return true;
  };
  const status = await accept(b, a, value);
  expect(status.state).toBe("offered");
  expect(status.retryAt).toBeGreaterThan(b.ports.now!());
  expect(b.events.filter((event) => event.type === "retrying")).toHaveLength(1);
  expect(b.events.at(-1)).toMatchObject({ state: "offered", retryAt: status.retryAt });
  expect(b.component.list({ purpose: PURPOSE, active: true })[0].retryAt).toBe(status.retryAt);
  a.onRequest = (req, res) => {
    if (!req.url?.endsWith("/receipt")) {
      return false;
    }
    res.writeHead(503);
    res.end();
    return true;
  };
  b.advance();
  await b.component.touch();
  const arrived = b.component.status(value.setId)!;
  expect(arrived).toMatchObject({ state: "arrived", receipt: "pending" });
  expect(arrived.retryAt).toBeGreaterThan(b.ports.now!());
  expect(b.events.filter((event) => event.type === "retrying")).toHaveLength(2);
  expect(b.events.at(-1)).toMatchObject({ state: "arrived", retryAt: arrived.retryAt });
});
it("accepts a verified receipt after byte-serving expiry", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  a.advance(LIMITS.ttlMs + 1);
  await a.component.touch();
  expect(a.component.status(value.setId)?.reason).toBe("expired");
  const response = await signed(
    b,
    a,
    value.manifestUrl.replace("manifest", "receipt"),
    "POST",
    Buffer.from(
      JSON.stringify({
        v: 1,
        setId: value.setId,
        manifestSha256: value.manifestSha256,
        files: [{ index: 0, ok: true, outcome: "received" }],
      }),
    ),
  );
  expect(response.status).toBe(204);
  expect(a.component.status(value.setId)?.state).toBe("arrived");
});
it("does not spend the authority refusal budget on moved or changed sources", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { file: "bytes" });
  await fsp.writeFile(path.join(a.sources, "file"), "changed");
  for (let i = 0; i <= LIMITS.refusals; i++) {
    const response = await signed(b, a, value.manifestUrl.replace("manifest", "f/0"));
    expect(response.status).toBe(409);
    await response.body?.cancel();
  }
  expect((await signed(b, a, value.manifestUrl)).status).toBe(200);
});
it("contains rejected async observers without losing transfer completion", async () => {
  const { a, b } = await setup();
  b.ports.onEvent = async () => {
    throw new Error("PRIVATE_OBSERVER_ERROR");
  };
  const value = await offer(a, b, { file: "bytes" });
  expect((await accept(b, a, value)).state).toBe("arrived");
  await new Promise<void>((resolve) => setImmediate(resolve));
});
it("refuses too many offered files before opening a source", async () => {
  const { a, b } = await setup();
  const openSource = vi.fn(a.ports.openSource.bind(a.ports));
  a.ports.openSource = openSource;
  const result = await a.component.offer({
    toPeerId: b.id,
    purpose: PURPOSE,
    files: Array.from({ length: LIMITS.files + 1 }, (_, index) => ({
      sourceRef: `${index}`,
      relativePath: `${index}`,
    })),
  });
  expect(result).toEqual({ ok: false, reason: "invalid_offer" });
  expect(openSource).not.toHaveBeenCalled();
});

it("waits for all workers before releasing storage after a persistence failure", async () => {
  const { a, b } = await setup();
  const value = await offer(a, b, { first: "first", second: "second" });
  const publish = b.ports.publish.bind(b.ports);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publishing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let rejectFirst = false;
  let rejectedWrites = 0;
  b.ports.publish = async (input) => {
    if (input.relativePath === "second") {
      entered();
      await gate;
    }
    const result = await publish(input);
    if (input.relativePath === "first") {
      rejectFirst = true;
    }
    return result;
  };
  const prepare = b.db.prepare.bind(b.db);
  vi.spyOn(b.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.startsWith("INSERT INTO instance_transfer_files")) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (rejectFirst && args[1] === 0) {
          rejectedWrites++;
          throw new Error("write_unavailable");
        }
        return Reflect.apply(run, statement, args) as ReturnType<typeof run>;
      };
    }
    return statement;
  });
  await b.component.accept({ fromPeerId: a.id, offer: value, purpose: PURPOSE, destination: b.destination });
  const pass = b.component.touch();
  try {
    await publishing;
    await vi.waitFor(() => expect(rejectedWrites).toBeGreaterThanOrEqual(2));
    expect(b.released).toBe(0);
    expect((await fsp.readdir(b.tempRoot)).length).toBeGreaterThan(0);
  } finally {
    rejectFirst = false;
    release();
    await pass;
  }
  expect(b.released).toBe(1);
});
