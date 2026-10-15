import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fsp from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reserveStorage } from "../infra/storage-admission.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  createInstanceTransfer,
  type InstanceTransferPorts,
  type InstanceTransferOptions,
  type TransferEvent,
  type TransferFetchInit,
  type TransferOffer,
} from "./index.js";

export const PURPOSE = { kind: "test", ref: "conversation" };
export type Component = ReturnType<typeof createInstanceTransfer>;
export type TestPeer = Awaited<ReturnType<typeof testPeer>>;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export async function testPeer(
  id: string,
  secret: Buffer,
  addresses: Map<string, string>,
  existingRoot?: string,
  options: Pick<InstanceTransferOptions, "allowLoopbackHttp"> = {},
) {
  const root = existingRoot ?? (await fsp.mkdtemp(path.join(os.tmpdir(), "instance-transfer-test-")));
  const tempRoot = path.join(root, "temp");
  const destination = path.join(root, "destination");
  const sources = path.join(root, "sources");
  for (const dir of [tempRoot, destination, sources]) {
    await fsp.mkdir(dir, { mode: 0o700, recursive: true });
  }
  let db = new DatabaseSync(path.join(root, "1p.db"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  migratePlayerOneDb(db);
  let clock = Date.now();
  const events: TransferEvent[] = [];
  const requests: Array<{ method: string; path: string; range?: string }> = [];
  let allowed = true;
  let full = false;
  let admissions = 0;
  let released = 0;
  let failRevalidate = false;
  let onRequest: ((req: IncomingMessage, res: ServerResponse) => boolean) | undefined;
  let intercept: ((response: Response, url: string, init: TransferFetchInit) => Promise<Response>) | undefined;
  const sign = (peer: string, method: string, url: string, body: Buffer | null) =>
    createHmac("sha256", secret)
      .update(`${peer}\n${method}\n${url}\n${hash(body ?? Buffer.alloc(0))}`)
      .digest("hex");
  const ports: InstanceTransferPorts = {
    localPeerId: () => id,
    publicBaseUrl: () => (options.allowLoopbackHttp ? (addresses.get(id) ?? null) : `https://${id}.example`),
    now: () => clock,
    verifyRequest: async (req, body) => {
      const peerId = req.headers["x-test-peer"];
      const signature = req.headers["x-test-signature"];
      if (typeof peerId !== "string" || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) {
        return { ok: false };
      }
      const expected = sign(peerId, req.method ?? "GET", req.url ?? "/", body);
      return timingSafeEqual(Buffer.from(expected), Buffer.from(signature)) ? { ok: true, peerId } : { ok: false };
    },
    signedFetch: async (peerId, url, init) => {
      const target = new URL(url);
      // The production transport pins the paired origin. This consumer enforces the same port contract.
      if (target.origin !== (options.allowLoopbackHttp ? addresses.get(peerId) : `https://${peerId}.example`)) {
        throw new Error("wrong_origin");
      }
      const local = addresses.get(peerId);
      if (!local) {
        throw new Error("offline");
      }
      const response = await fetch(`${local}${target.pathname}${target.search}`, {
        method: init.method,
        redirect: init.redirect,
        signal: init.signal,
        headers: {
          ...init.headers,
          "x-test-peer": id,
          "x-test-signature": sign(id, init.method, target.pathname + target.search, init.body ?? null),
        },
        ...(init.body ? { body: new Uint8Array(init.body) } : {}),
      });
      return intercept ? intercept(response, url, init) : response;
    },
    mayServe: async () => allowed,
    openSource: async (sourceRef) => ({
      handle: await fsp.open(path.join(sources, sourceRef), "r"),
    }),
    admitStorage: async (bytes) => {
      admissions++;
      if (full) {
        return { ok: false, reason: "storage_refused" };
      }
      const result = await reserveStorage({
        demands: [{ path: destination, peakBytes: bytes, label: "test destination" }],
      });
      if (!result.ok) {
        return { ok: false, reason: "storage_refused" };
      }
      return {
        release: () => {
          released++;
          result.reservation.release();
        },
        revalidate: async ({ publishBytes }) => {
          if (failRevalidate) {
            return { ok: false, reason: "storage_refused" };
          }
          const checked = await result.reservation.revalidate([
            { path: destination, peakBytes: publishBytes, label: "test destination" },
          ]);
          return checked.ok ? { ok: true } : { ok: false, reason: "storage_refused" };
        },
      };
    },
    publish: async (p) => {
      const out = path.join(p.destination, p.relativePath);
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.copyFile(p.tempPath, out);
      return { publishedRef: p.relativePath };
    },
    findExisting: async (p) => {
      const existing = await fsp.readFile(path.join(p.destination, p.relativePath)).catch(() => null);
      return existing && existing.length === p.length && hash(existing) === p.sha256
        ? { publishedRef: p.relativePath }
        : null;
    },
    onEvent: (event) => {
      events.push(event);
    },
  };
  let component = createInstanceTransfer(ports, { ...options, db, tempRoot });
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "GET", path: req.url ?? "/", range: req.headers.range });
    if (onRequest?.(req, res)) {
      return;
    }
    void component
      .handleRequest(req, res)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      })
      .catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("no address");
  }
  addresses.set(id, `http://127.0.0.1:${address.port}`);
  return {
    id,
    root,
    get db() {
      return db;
    },
    sources,
    destination,
    tempRoot,
    ports,
    events,
    requests,
    get component() {
      return component;
    },
    restart() {
      db.close();
      db = new DatabaseSync(path.join(root, "1p.db"));
      db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
      component = createInstanceTransfer(ports, { ...options, db, tempRoot });
    },
    advance(ms = 60_001) {
      clock += ms;
    },
    set allowed(value: boolean) {
      allowed = value;
    },
    set full(value: boolean) {
      full = value;
    },
    set failRevalidate(value: boolean) {
      failRevalidate = value;
    },
    set intercept(value: typeof intercept) {
      intercept = value;
    },
    set onRequest(value: typeof onRequest) {
      onRequest = value;
    },
    get admissions() {
      return admissions;
    },
    get released() {
      return released;
    },
    async close() {
      for (const row of db
        .prepare(
          "SELECT set_id FROM instance_transfer_sets WHERE direction='inbound' AND state IN ('offered','fetching')",
        )
        .all() as Array<{ set_id: string }>) {
        await component.cancel(row.set_id);
      }
      await component.touch();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      await fsp.rm(root, { recursive: true, force: true });
    },
  };
}
export async function pair(options: Pick<InstanceTransferOptions, "allowLoopbackHttp"> = {}) {
  const secret = randomBytes(32);
  const addresses = new Map<string, string>();
  const a = await testPeer("alpha", secret, addresses, undefined, options);
  const b = await testPeer("beta", secret, addresses, undefined, options);
  return {
    a,
    b,
    async close() {
      await b.close();
      await a.close();
    },
  };
}
export async function offer(
  sender: TestPeer,
  receiver: TestPeer,
  files: Record<string, Buffer | string>,
): Promise<TransferOffer> {
  for (const [name, bytes] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(sender.sources, name)), { recursive: true });
    await fsp.writeFile(path.join(sender.sources, name), bytes);
  }
  const result = await sender.component.offer({
    toPeerId: receiver.id,
    purpose: PURPOSE,
    files: Object.keys(files).map((relativePath) => ({ sourceRef: relativePath, relativePath })),
  });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.offer;
}
export async function accept(receiver: TestPeer, sender: TestPeer, value: TransferOffer) {
  const result = await receiver.component.accept({
    fromPeerId: sender.id,
    offer: value,
    purpose: PURPOSE,
    destination: receiver.destination,
  });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  await receiver.component.touch();
  return receiver.component.status(value.setId)!;
}
export async function signed(
  peer: TestPeer,
  to: TestPeer,
  url: string,
  method: "GET" | "HEAD" | "POST" = "GET",
  body?: Buffer,
  headers?: Record<string, string>,
) {
  return peer.ports.signedFetch(to.id, url, {
    method,
    body,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}
