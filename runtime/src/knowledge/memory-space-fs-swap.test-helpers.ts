/**
 * A hook on the file-system calls a Memory Space write makes, for the tests
 * that swap a link in from inside the call the write is about to make (the
 * `*.hostile.test.ts` files beside the Space writers). A swap made that way
 * fires on every run, and on the old code as well as the new, since the hook
 * wraps the by-path calls the old code made too. A test file mocks `node:fs`
 * and `fs` with `wrapFs`, and `fs/promises` with `wrapFsPromises` where the
 * code under test uses it, loading this module through `vi.hoisted` so the
 * mock factories can reach it:
 *
 *   const swap = await vi.hoisted(async () => await import("./memory-space-fs-swap.test-helpers.js"));
 *   vi.mock("node:fs", async (importOriginal) => swap.wrapFs(await importOriginal()));
 *
 * It imports nothing at run time, so loading it never loads a module it wraps;
 * its own file-system calls go to the module it was handed, past the hook.
 */

import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";

type Before = (op: string, args: unknown[]) => void;

const hook: { before?: Before; fs?: typeof Fs } = {};

/** The synchronous calls the writers make, and the old by-path ones they replaced. */
const SYNC_OPS = ["openSync", "renameSync", "mkdirSync", "lstatSync", "existsSync", "writeFileSync", "appendFileSync"];
/** The promise calls the old by-path writers made. */
const PROMISE_OPS = ["access", "writeFile", "readFile", "appendFile", "mkdir", "lstat", "rename"];

function hooked(actual: object, ops: readonly string[]): Record<string, unknown> {
  const wrapped: Record<string, unknown> = {};
  for (const op of ops) {
    const fn = (actual as Record<string, unknown>)[op] as (...args: unknown[]) => unknown;
    wrapped[op] = (...args: unknown[]) => {
      hook.before?.(op, args);
      return fn(...args);
    };
  }
  return wrapped;
}

/** `node:fs` (or `fs`) with each call handed to the hook first, then made as it was asked. */
export function wrapFs(actual: typeof Fs): typeof Fs {
  hook.fs = actual;
  const wrapped = hooked(actual, SYNC_OPS);
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } } as typeof Fs;
}

/** `fs/promises` the same way. */
export function wrapFsPromises(actual: typeof FsPromises): typeof FsPromises {
  const wrapped = hooked(actual, PROMISE_OPS);
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } } as typeof FsPromises;
}

/** Runs `swap` once, just before the first file-system call that `when` picks. True once it has run. */
export function swapOnce(when: (op: string, args: unknown[]) => boolean, swap: () => void): () => boolean {
  let swapped = false;
  hook.before = (op, args) => {
    if (!swapped && when(op, args)) {
      swapped = true;
      hook.before = undefined;
      swap();
    }
  };
  return () => swapped;
}

/** No swap waiting: for each test's teardown. */
export function clearSwap(): void {
  hook.before = undefined;
}

function realFs(): typeof Fs {
  if (!hook.fs) {
    throw new Error("memory-space-fs-swap: node:fs is not mocked with wrapFs in this test file");
  }
  return hook.fs;
}

/** Where a `/proc/self/fd/<fd>/<name>` path really leads now; any other path as it is. */
export function realOf(at: unknown): string {
  const text = String(at);
  const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(text);
  if (!match) {
    return text;
  }
  try {
    return `${realFs().readlinkSync(`/proc/self/fd/${match[1]}`)}${match[2] ?? ""}`;
  } catch {
    return text;
  }
}

/** Whether a call's arguments name `file` (a path ending `/<file>`), through a held descriptor or by path. */
export function names(args: unknown[], file: string): boolean {
  return args.some((arg) => realOf(arg).endsWith(`/${file}`));
}

/** Whether a call makes a file: a by-path write (the old code), or an open with O_CREAT (the writer). */
export function creates(op: string, args: unknown[]): boolean {
  if (op === "writeFileSync" || op === "writeFile") {
    return true;
  }
  return op === "openSync" && (Number(args[1]) & realFs().constants.O_CREAT) !== 0;
}

/** Whether a call replaces or writes a file that is there: a by-path write (the old code), or the writer's rename. */
export function replaces(op: string): boolean {
  return op === "writeFileSync" || op === "writeFile" || op === "renameSync";
}

/** `at`, whatever it is, replaced by a link to `target`. */
export function relink(at: string, target: string): void {
  const fs = realFs();
  fs.rmSync(at, { recursive: true, force: true });
  fs.symlinkSync(target, at);
}
