/**
 * The card chunk (host/cards-chunk.ts: the engine, the surface and the views), loaded once per page and shared by
 * every card on it. A card's mount starts the download when it first mounts, beside the read of its record, and draws
 * from the module itself in the commit the later of the two arrives (planning/ui-cards/lanes/settle.md). Before, the
 * chunk was a `React.lazy` view rendered only once the record was in: the download waited for the record, and even a
 * chunk already in the browser's cache suspended its first render, so the card's place stood blank 147 to 787 ms
 * after the thread showed. A module that is in draws at once; nothing waits on a Suspense retry.
 *
 * The download goes through the lazy-load retry policy (lib/lazyWithRetry.ts): one retry, then one reload per window
 * for a chunk a deploy swapped out. A chunk that still fails is reported, and the next mount asks again.
 */
import { useSyncExternalStore } from "react";
import { loadWithRetry } from "@/lib/lazyWithRetry";

export type CardsChunk = typeof import("../host/cards-chunk");

export type CardsChunkLoad = { status: "idle" | "loading" } | { status: "ready"; chunk: CardsChunk } | { status: "error"; error: unknown };

const importChunk = () => import("../host/cards-chunk");

let load: CardsChunkLoad = { status: "idle" };
const listeners = new Set<() => void>();

function publish(next: CardsChunkLoad): void {
  load = next;
  for (const listener of [...listeners]) listener();
}

/** Starts the download once per page; while it runs, or once the chunk is in, a call does nothing. */
export function loadCardsChunk(): void {
  if (load.status === "loading" || load.status === "ready") return;
  // Nobody draws differently while it loads, so the start is not announced.
  load = { status: "loading" };
  loadWithRetry(importChunk).then(
    (chunk) => publish({ status: "ready", chunk }),
    (error: unknown) => publish({ status: "error", error }),
  );
}

export function subscribeCardsChunk(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function readCardsChunk(): CardsChunkLoad {
  return load;
}

/** The chunk as this render sees it: `ready` with the module, `error` when it could not be loaded, else not yet. */
export function useCardsChunk(): CardsChunkLoad {
  return useSyncExternalStore(subscribeCardsChunk, readCardsChunk);
}
