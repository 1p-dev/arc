import { vi } from "vitest";

/**
 * Stand-ins for the two things one browser's pages share, Web Locks and a broadcast channel, which jsdom lacks or runs
 * outside the test's timers. The locks follow the standard's queue: first come first served, shared ones together, and a
 * waiting request can be aborted while a held one can't. A second `openBrowser()` is another browser: it shares nothing.
 */
type Held = { name: string; mode: LockMode };
type Waiting = Held & { grant: () => void };

function fakeLocks() {
  const held: Held[] = [];
  const queue: Waiting[] = [];
  const settle = () => {
    for (const next of [...queue]) {
      const before = [...held, ...queue.slice(0, queue.indexOf(next))].filter(({ name }) => name === next.name);
      if (before.length > 0 && (next.mode === "exclusive" || before.some(({ mode }) => mode === "exclusive"))) continue;
      queue.splice(queue.indexOf(next), 1);
      held.push(next);
      next.grant();
    }
  };
  return {
    async request(name: string, options: LockOptions, run: () => unknown) {
      const { mode = "exclusive", signal } = options;
      let mine: Held;
      await new Promise<void>((grant, refuse) => {
        if (signal?.aborted) return refuse(new DOMException("", "AbortError"));
        const waiting: Waiting = { name, mode, grant };
        mine = waiting;
        queue.push(waiting);
        signal?.addEventListener("abort", () => {
          if (!queue.includes(waiting)) return;
          queue.splice(queue.indexOf(waiting), 1);
          refuse(new DOMException("", "AbortError"));
          settle();
        });
        settle();
      });
      try {
        return await run();
      } finally {
        held.splice(held.indexOf(mine), 1);
        settle();
      }
    },
    query: async () => ({ held: held.map(({ name, mode }) => ({ name, mode })), pending: [] }),
  };
}

function fakeChannels() {
  const open = new Set<{ name: string; onmessage: ((event: { data: unknown }) => void) | null }>();
  return class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(readonly name: string) {
      open.add(this);
    }
    postMessage(data: unknown) {
      const others = [...open].filter((channel) => channel !== this && channel.name === this.name);
      queueMicrotask(() => others.forEach((channel) => open.has(channel) && channel.onmessage?.({ data: structuredClone(data) })));
    }
    close() {
      open.delete(this);
    }
  };
}

/** Makes the page one of a new browser's. Undo with `vi.unstubAllGlobals()` and `closeBrowser()`. */
export function openBrowser(): void {
  vi.stubGlobal("BroadcastChannel", fakeChannels());
  Object.defineProperty(navigator, "locks", { configurable: true, value: fakeLocks() });
}

export function closeBrowser(): void {
  Reflect.deleteProperty(navigator, "locks");
}
