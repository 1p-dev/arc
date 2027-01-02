import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { SearchRequest } from "./server.js";

/** The search did not finish inside its deadline; its process was killed. */
export class SearchTimeoutError extends Error {}

/** The caller closed its request before the search finished; nobody is left to answer. */
export class SearchAbandonedError extends Error {}

/** Too many searches already waiting; refused at once rather than queued. */
export class SearchBusyError extends Error {}

export type SearchRunnerOptions = {
  /** The index database, opened read-only by each search process. */
  dbPath: string;
  /** Deadline per search, counted from when it arrives, queueing included. */
  timeoutMs: number;
  /** Search processes kept, so a slow search does not hold the others. */
  processes: number;
  /** Searches allowed to wait for a free process before new ones are refused. */
  maxQueued: number;
  /** The search process entry; tests only. */
  entry?: string;
  /** How long a new process may take to open the index and say it is ready. */
  bootTimeoutMs?: number;
  /**
   * Minimum time a queued search must have left before being handed to a ready
   * process; defaults to min(250 ms, timeoutMs / 4). Searches with less left
   * expire in the queue instead of risking killing a healthy replacement.
   */
  minRemainingMs?: number;
  /** Clock used for remaining-time checks; tests only. */
  now?: () => number;
};

type Job = {
  id: number;
  request: SearchRequest;
  resolve: (body: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  deadlineAt: number;
  fallback?: string;
};

type Slot = {
  child: ChildProcess | null;
  /** The process has opened the index and listens for searches. */
  ready: boolean;
  job: Job | null;
  bootTimer: NodeJS.Timeout | null;
};

type Message =
  | { ready: true } | { id: number; fallback: string }
  | { id: number; ok: true; body: string } | { id: number; ok: false; error: string };

const DEFAULT_BOOT_TIMEOUT_MS = 10_000;
const BOOT_BACKOFF_FIRST_MS = 200;
const BOOT_BACKOFF_MAX_MS = 2_000;

/**
 * Runs searches in child processes, each with a deadline. better-sqlite3 cannot interrupt
 * a statement, and terminating a worker thread does not stop a native call in flight, so a
 * search past its deadline is ended by killing its process: the CPU it held is freed at
 * once, the caller gets a SearchTimeoutError, and a replacement process starts at once,
 * so the pool stays warm.
 * A search whose caller has gone is ended the same way: waiting, it leaves the queue;
 * running, its process is killed. Otherwise requests given up on while the server was
 * busy would all run first, and hold every process while live callers wait.
 * The server's own thread (indexing, status, every other request) never runs a search.
 *
 * A search is handed only to a process that has said it is ready. While a replacement
 * boots, searches stay in the queue, where any that run out of time expire without
 * killing anything, so one timeout costs one respawn, never a fork-and-kill chain. A
 * process that dies before it is ready backs the respawn off (200 ms doubling to 2 s).
 */
export class SearchRunner {
  private readonly slots: Slot[];
  private readonly queue: Job[] = [];
  private nextId = 1;
  private closed = false;
  /** Set by the first search: from then on every slot keeps a process, warm. */
  private started = false;
  private bootFailures = 0;
  private respawnAt = 0;
  private respawnTimer: NodeJS.Timeout | null = null;
  private readonly minRemainingMs: number;
  private readonly now: () => number;

  constructor(private readonly options: SearchRunnerOptions) {
    this.slots = Array.from({ length: Math.max(1, options.processes) }, () => ({
      child: null,
      ready: false,
      job: null,
      bootTimer: null,
    }));
    this.minRemainingMs = Math.max(0, options.minRemainingMs ?? Math.min(250, Math.floor(options.timeoutMs / 4)));
    this.now = options.now ?? Date.now;
  }

  /** `callerGone` aborts when the caller stops waiting for this search. */
  run(request: SearchRequest, callerGone?: AbortSignal): Promise<string> {
    if (this.closed) {
      return Promise.reject(new Error("search runner closed"));
    }
    if (callerGone?.aborted) {
      return Promise.reject(new SearchAbandonedError("caller gone before the search started"));
    }
    if (this.queue.length >= this.options.maxQueued) {
      return Promise.reject(new SearchBusyError(`${this.queue.length} searches already waiting`));
    }
    return new Promise<string>((resolve, reject) => {
      const job: Job = {
        id: this.nextId++,
        request,
        resolve,
        reject,
        timer: setTimeout(() => this.expire(job), this.options.timeoutMs),
        deadlineAt: this.now() + this.options.timeoutMs,
      };
      callerGone?.addEventListener("abort", () => this.abandon(job), { once: true });
      this.queue.push(job);
      this.started = true;
      this.pump();
    });
  }

  /** Kill every search process and fail what is waiting. */
  close(): void {
    this.closed = true;
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    for (const job of this.queue.splice(0)) {
      this.settle(job, new Error("search runner closed"));
    }
    for (const slot of this.slots) {
      const job = slot.job;
      this.discard(slot);
      if (job) {
        this.settle(job, new Error("search runner closed"));
      }
    }
  }

  /** Start processes for idle slots, and hand queued searches to ready ones. */
  private pump(): void {
    if (this.closed) {
      return;
    }
    for (const slot of this.slots) {
      if (slot.child && !isAlive(slot.child)) {
        // Gone before its exit event was handled: settle its search, never hand it another.
        this.lose(slot, "search process disconnected");
      }
      if (!slot.child) {
        if (!this.started || !this.mayRespawn()) {
          continue;
        }
        this.spawn(slot);
        continue;
      }
      if (!slot.ready || slot.job || this.queue.length === 0) {
        continue;
      }
      const job = this.takeRunnableJob();
      if (!job) {
        continue;
      }
      const child = slot.child;
      slot.job = job;
      try {
        child.send({ id: job.id, request: job.request }, (error) => {
          if (error && slot.job === job) {
            this.fail(slot, child, `could not reach search process: ${error.message}`);
          }
        });
      } catch (error) {
        this.fail(
          slot,
          child,
          `could not reach search process: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** Pop the next queued search with enough time left to run; expire any that are about to time out. */
  private takeRunnableJob(): Job | null {
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      if (job.deadlineAt - this.now() < this.minRemainingMs) {
        this.settle(job, new SearchTimeoutError(`waited ${this.options.timeoutMs}ms for a search process`));
        continue;
      }
      return job;
    }
    return null;
  }

  private mayRespawn(): boolean {
    const wait = this.respawnAt - Date.now();
    if (wait <= 0) {
      return true;
    }
    if (!this.respawnTimer) {
      this.respawnTimer = setTimeout(() => {
        this.respawnTimer = null;
        this.pump();
      }, wait);
    }
    return false;
  }

  private spawn(slot: Slot): void {
    const entry = this.options.entry ?? defaultEntry();
    let child: ChildProcess;
    try {
      child = fork(entry, [this.options.dbPath], {
        // Source runs (tests, tsx dev) need the TypeScript loader; the built image runs plain JS.
        execArgv: entry.endsWith(".ts") ? ["--import", "tsx"] : [],
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
    } catch (error) {
      // fork can throw at once under pressure (EAGAIN, ENOMEM, EMFILE): back off, never crash.
      console.error(
        `[search] could not start a search process: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.bootFailed();
      this.mayRespawn();
      return;
    }
    slot.child = child;
    slot.ready = false;
    slot.bootTimer = setTimeout(
      () => this.fail(slot, child, "search process did not become ready"),
      this.options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS,
    );
    child.on("message", (message: Message) => {
      if (slot.child !== child) {
        return;
      }
      if ("ready" in message) {
        slot.ready = true;
        this.clearBootTimer(slot);
        this.bootFailures = 0;
        this.pump();
        return;
      }
      if ("fallback" in message) {
        if (slot.job && slot.job.id === message.id) {
          slot.job.fallback = message.fallback;
        }
        return;
      }
      if (!slot.job || slot.job.id !== message.id) {
        return;
      }
      const job = slot.job;
      slot.job = null;
      if (message.ok) {
        this.settle(job, undefined, message.body);
      } else {
        this.settle(job, new Error(message.error));
      }
      this.pump();
    });
    child.on("error", (error) => this.fail(slot, child, `search process error: ${error.message}`));
    child.on("exit", (code, signal) => this.fail(slot, child, `search process exited (${signal ?? code})`));
    // The IPC channel closes before "exit" fires; a process that cannot answer is lost now.
    child.on("disconnect", () => this.fail(slot, child, "search process disconnected"));
  }

  /** The slot's process is gone or unusable: fail its search, and start another. */
  private fail(slot: Slot, child: ChildProcess, reason: string): void {
    if (slot.child !== child) {
      return;
    }
    this.lose(slot, reason);
    this.pump();
  }

  /** Empty a slot whose process is lost, settling its search and counting a failed start. */
  private lose(slot: Slot, reason: string): void {
    const bootedOk = slot.ready;
    const job = slot.job;
    this.discard(slot);
    if (!bootedOk) {
      this.bootFailed();
    }
    if (job) {
      this.settle(job, new Error(reason));
    }
  }

  private bootFailed(): void {
    this.bootFailures += 1;
    const backoff = Math.min(BOOT_BACKOFF_FIRST_MS * 2 ** (this.bootFailures - 1), BOOT_BACKOFF_MAX_MS);
    this.respawnAt = Date.now() + backoff;
  }

  private expire(job: Job): void {
    const { timeoutMs } = this.options;
    const slot = this.slots.find((s) => s.job === job);
    if (slot && job.fallback !== undefined) {
      console.warn(`[search] second pass ran past ${timeoutMs}ms; keeping first-pass hits`);
      this.discard(slot);
      this.settle(job, undefined, job.fallback);
      this.pump();
      return;
    }
    this.end(job, {
      waiting: new SearchTimeoutError(`waited ${timeoutMs}ms for a search process`),
      running: new SearchTimeoutError(`search ran past ${timeoutMs}ms; its process was killed`),
    });
  }

  private abandon(job: Job): void {
    this.end(job, {
      waiting: new SearchAbandonedError("caller gone while the search waited"),
      running: new SearchAbandonedError("caller gone while the search ran; its process was killed"),
    });
  }

  /** End a search early, killing its process if it runs. Does nothing once it is settled. */
  private end(job: Job, errors: { waiting: Error; running: Error }): void {
    const queued = this.queue.indexOf(job);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.settle(job, errors.waiting);
      return;
    }
    const slot = this.slots.find((s) => s.job === job);
    if (!slot) {
      return;
    }
    this.discard(slot);
    this.settle(job, errors.running);
    this.pump();
  }

  /** Kill the slot's process, if any, and empty the slot. */
  private discard(slot: Slot): void {
    this.clearBootTimer(slot);
    const child = slot.child;
    slot.child = null;
    slot.ready = false;
    slot.job = null;
    child?.kill("SIGKILL");
  }

  private clearBootTimer(slot: Slot): void {
    if (slot.bootTimer) {
      clearTimeout(slot.bootTimer);
      slot.bootTimer = null;
    }
  }

  private settle(job: Job, error?: Error, body?: string): void {
    clearTimeout(job.timer);
    if (error) {
      job.reject(error);
    } else {
      job.resolve(body ?? "");
    }
  }
}

function isAlive(child: ChildProcess): boolean {
  return child.connected && child.exitCode === null && child.signalCode === null;
}

function defaultEntry(): string {
  const self = fileURLToPath(import.meta.url);
  return self.replace(/search-runner\.(ts|js)$/, "search-process.$1");
}
