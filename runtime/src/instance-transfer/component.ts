import type { DatabaseSync } from "node:sqlite";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { LIMITS, refuse, type TransferPurpose, type TransferRefusal } from "./contract.js";
import { observe } from "./observation.js";
import { offerFiles } from "./offer.js";
import { Partials } from "./partials.js";
import type { InstanceTransferOptions, InstanceTransferPorts } from "./ports.js";
import { Receiver } from "./receiver.js";
import { createRoute } from "./route.js";
import { TransferStore, projectStatus, initialRow } from "./store.js";
import { parseOffer } from "./validation.js";

type Running = { controller: AbortController; done: Promise<void> };
function runningFor(db: DatabaseSync): Map<string, Running> {
  const all = resolveGlobalSingleton<WeakMap<DatabaseSync, Map<string, Running>>>(
    Symbol.for("easy.instance-transfer.running"),
    () => new WeakMap(),
  );
  let running = all.get(db);
  if (!running) {
    running = new Map();
    all.set(db, running);
  }
  return running;
}
function samePurpose(a: TransferPurpose, b: TransferPurpose): boolean {
  return a.kind === b.kind && a.ref === b.ref;
}
export function createInstanceTransfer(ports: InstanceTransferPorts, options: InstanceTransferOptions = {}) {
  const store = new TransferStore(options.db);
  const partials = new Partials(ports.localPeerId(), options.tempRoot);
  const receiver = new Receiver(ports, store, partials);
  const running = runningFor(store.db);
  const now = ports.now ?? Date.now;
  const status = (setId: string) => {
    const row = store.get(setId);
    return row ? projectStatus(row, store.files(setId)) : null;
  };

  function start(setId: string): Promise<void> {
    const existing = running.get(setId);
    if (existing) {
      return existing.done;
    }
    const controller = new AbortController();
    // Register before the first await; multiple touch/accept callers share exactly one job.
    const done = Promise.resolve()
      .then(async () => {
        let row = store.get(setId);
        if (!row || row.direction !== "inbound") {
          return;
        }
        if ((row.state === "offered" || row.state === "fetching") && row.nextAttemptAt <= now()) {
          const interrupted = row.state === "fetching";
          const claimed = await store.change(setId, (current, files) => {
            if (current.state !== "offered" && current.state !== "fetching") {
              return false;
            }
            if (current.attempts >= LIMITS.attempts) {
              current.state = "failed";
              current.receiptState = "pending";
              for (const file of files) {
                if (file.state === "pending") {
                  file.state = "failed";
                  file.reason = "interrupted";
                }
              }
              return;
            }
            delete current.failure;
            current.state = "fetching";
            current.attempts++;
          });
          row = store.get(setId)!;
          if (claimed && row.state === "fetching") {
            observe(ports, store, setId, interrupted ? "recovered" : "fetching");
            await receiver.fetch(row, controller.signal);
          }
        }
        row = store.get(setId)!;
        if (row.state === "failed" || row.state === "cancelled") {
          for (const file of store.files(setId)) {
            await partials.remove(setId, file.index);
          }
        }
        await receiver.receipt(row, controller.signal);
      })
      .catch(() => {
        // Persistence failure leaves the row claim for a later touch; no unhandled boot promise.
        observe(ports, store, setId, "failed");
      })
      .finally(() => {
        if (running.get(setId)?.controller === controller) {
          running.delete(setId);
        }
      });
    running.set(setId, { controller, done });
    return done;
  }

  return {
    handleRequest: createRoute(ports, store),
    offer: (p: Parameters<typeof offerFiles>[2]) => offerFiles(ports, store, p, options.allowLoopbackHttp),
    async accept(p: {
      fromPeerId: string;
      offer: unknown;
      purpose: TransferPurpose;
      destination: string;
    }): Promise<{ ok: true; setId: string } | TransferRefusal> {
      if (p.fromPeerId === ports.localPeerId()) {
        return refuse("self_transfer");
      }
      const offer = parseOffer(p.offer, options.allowLoopbackHttp);
      if (!offer) {
        return refuse("invalid_offer");
      }
      try {
        const row = initialRow({
          offer,
          peerId: p.fromPeerId,
          purpose: p.purpose,
          direction: "inbound",
          now: now(),
        });
        row.destination = p.destination;
        if (!(await store.insert(row))) {
          const previous = store.get(offer.setId);
          if (
            !previous ||
            previous.direction !== "inbound" ||
            previous.peerId !== p.fromPeerId ||
            previous.offer.manifestSha256 !== offer.manifestSha256 ||
            previous.offer.manifestUrl !== offer.manifestUrl ||
            previous.offer.fileCount !== offer.fileCount ||
            previous.offer.totalBytes !== offer.totalBytes ||
            !samePurpose(previous.purpose, p.purpose) ||
            previous.destination !== p.destination
          ) {
            return refuse("invalid_offer");
          }
        } else {
          observe(ports, store, offer.setId, "offered");
        }
        void start(offer.setId);
        return { ok: true, setId: offer.setId };
      } catch {
        return refuse("unavailable");
      }
    },
    async touch(): Promise<void> {
      for (const row of store.list()) {
        if (row.direction === "inbound") {
          await start(row.setId);
        }
      }
      await partials.reap(
        now(),
        new Set(
          store
            .list()
            .filter((row) => row.direction === "inbound" && (row.state === "offered" || row.state === "fetching"))
            .map((row) => row.setId),
        ),
      );
    },
    async cancel(setId: string): Promise<void> {
      const changed = await store.change(setId, (row, files) => {
        if (row.state === "arrived" || row.state === "cancelled" || row.state === "revoked") {
          return false;
        }
        row.state = "cancelled";
        row.failure = "cancelled";
        if (row.direction === "inbound") {
          row.receiptState = "pending";
        }
        for (const file of files) {
          if (file.state !== "arrived") {
            file.state = "failed";
            file.reason = "cancelled";
          }
        }
      });
      if (!changed) {
        return;
      }
      const job = running.get(setId);
      job?.controller.abort();
      await job?.done;
      for (const file of store.files(setId)) {
        await partials.remove(setId, file.index);
      }
      observe(ports, store, setId, "failed");
    },
    async revoke(q: { peerId: string } | { purpose: TransferPurpose }): Promise<void> {
      for (const row of store.list()) {
        if (
          row.direction !== "outbound" ||
          ("peerId" in q ? row.peerId !== q.peerId : !samePurpose(row.purpose, q.purpose))
        ) {
          continue;
        }
        await store.change(row.setId, (current) => {
          current.servingRevoked = true;
          if (current.state !== "arrived") {
            current.state = "revoked";
          }
        });
        if (row.state !== "arrived") {
          observe(ports, store, row.setId, "failed");
        }
      }
    },
    status,
  };
}
