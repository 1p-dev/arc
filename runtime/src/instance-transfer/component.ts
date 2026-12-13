import type { DatabaseSync } from "node:sqlite";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  LIMITS,
  refuse,
  type TransferListQuery,
  type TransferPurpose,
  type TransferRefusal,
  type TransferStatus,
  type TransferSummary,
} from "./contract.js";
import { observe } from "./observation.js";
import { offerFiles } from "./offer.js";
import { Partials } from "./partials.js";
import type { InstanceTransferOptions, InstanceTransferPorts } from "./ports.js";
import { Receiver } from "./receiver.js";
import { createRoute, stopServing } from "./route.js";
import { TransferStore, projectStatus, projectSummary, initialRow } from "./store.js";
import { parseOffer } from "./validation.js";

type Running = { controller: AbortController; done: Promise<void> };
function runningFor(db: DatabaseSync): Map<string, Running> {
  const all = resolveGlobalSingleton<WeakMap<DatabaseSync, Map<string, Running>>>(
    Symbol.for("player-one.instance-transfer.running"),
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
  const now = ports.now ?? Date.now;
  const store = new TransferStore(options.db, now);
  const partials = new Partials(ports.localPeerId(), options.tempRoot, (setId) => {
    const destination = ports.tempRootFor ? store.get(setId)?.destination : undefined;
    return destination ? ports.tempRootFor?.(destination) : undefined;
  });
  const receiver = new Receiver(ports, store, partials);
  const running = runningFor(store.db);
  const passes = resolveGlobalSingleton<WeakMap<DatabaseSync, Promise<void>>>(
    Symbol.for("player-one.instance-transfer.touch"),
    () => new WeakMap(),
  );
  let lastReap = -Infinity;
  const status = (setId: string) => {
    const row = store.get(setId);
    return row ? projectStatus(row, store.files(setId)) : null;
  };
  /** `summary: true` drops the per-file picture and reads no file document: one grouped count for all the sets. */
  function list(q?: TransferListQuery & { summary?: false }): TransferStatus[];
  function list(q: TransferListQuery & { summary: true }): TransferSummary[];
  function list(q: TransferListQuery & { summary?: boolean } = {}): TransferStatus[] | TransferSummary[] {
    const rows = store.query(q);
    if (q.summary) {
      const counts = store.counts(rows.map((row) => row.setId));
      return rows.map((row) => projectSummary(row, counts.get(row.setId)));
    }
    return rows.map((row) => projectStatus(row, store.files(row.setId)));
  }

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
        if (
          (row.state === "offered" || row.state === "fetching") &&
          (row.nextAttemptAt <= now() || row.expiresAt <= now())
        ) {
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
    handleRequest: createRoute(ports, store, {
      peerConcurrency: options.peerConcurrency,
      globalConcurrency: options.globalConcurrency,
    }),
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
    touch(): Promise<void> {
      const existing = passes.get(store.db);
      if (existing) {
        return existing;
      }
      const pass = Promise.resolve()
        .then(async () => {
          const due = store.due(now());
          const started: Promise<void>[] = [];
          const active: Promise<void>[] = [];
          for (const { row, prune } of due) {
            if (prune && !running.has(row.setId)) {
              for (const file of store.files(row.setId)) {
                await partials.remove(row.setId, file.index);
              }
              await store.prune(row.setId, now());
            } else if (row.direction === "inbound") {
              const inFlight = running.get(row.setId);
              if (inFlight) {
                active.push(inFlight.done);
              } else {
                started.push(start(row.setId));
              }
            } else if (row.expiresAt <= now() && (row.state === "offered" || row.state === "fetching")) {
              const changed = await store.change(row.setId, (current, files) => {
                if (current.state !== "offered" && current.state !== "fetching") {
                  return false;
                }
                current.state = "failed";
                current.failure = "expired";
                for (const file of files) {
                  if (file.state !== "arrived") {
                    file.state = "failed";
                    file.reason = "expired";
                  }
                }
              });
              if (changed) {
                observe(ports, store, row.setId, "failed");
              }
            }
          }
          if (started.length > 0) {
            await Promise.all(started);
          } else if (active.length > 0) {
            await Promise.all(active);
          }
          if (now() - lastReap >= LIMITS.reapIntervalMs) {
            await partials.reap(now(), (setId) => {
              const row = store.get(setId);
              return Boolean(
                row && row.direction === "inbound" && (row.state === "offered" || row.state === "fetching"),
              );
            });
            lastReap = now();
          }
        })
        .finally(() => {
          if (passes.get(store.db) === pass) {
            passes.delete(store.db);
          }
        });
      passes.set(store.db, pass);
      return pass;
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
      stopServing(store.db, setId, "cancelled");
      const job = running.get(setId);
      job?.controller.abort();
      await job?.done;
      for (const file of store.files(setId)) {
        await partials.remove(setId, file.index);
      }
      observe(ports, store, setId, "failed");
    },
    async revoke(q: { peerId: string } | { purpose: TransferPurpose }): Promise<void> {
      for (const row of store.query({ ...q, direction: "outbound" }, false)) {
        const changed = await store.change(row.setId, (current) => {
          if (current.servingRevoked) {
            return false;
          }
          current.servingRevoked = true;
          if (current.state !== "arrived") {
            current.state = "revoked";
          }
        });
        if (changed) {
          stopServing(store.db, row.setId, "revoked");
        }
        if (changed && row.state !== "arrived") {
          observe(ports, store, row.setId, "failed");
        }
      }
    },
    status,
    list,
  };
}
