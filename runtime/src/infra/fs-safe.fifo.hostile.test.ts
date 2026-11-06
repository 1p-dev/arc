/**
 * A FIFO named as a file to read is refused without opening it (#92 review).
 *
 * Opening a FIFO for reading waits for a writer, and the open runs on a libuv
 * worker: four FIFO attachments parked the whole pool, and every other async
 * file call in the gateway waited behind them. The check is on the path's own
 * type before the open, and the open itself does not wait, so a FIFO swapped in
 * after the check is refused too.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalMediaWithinRoots } from "../media/local-media-read.js";
import { readLocalFileSafely } from "./fs-safe.js";

let dir: string;
let fifos: string[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mkfifo(name: string): string {
  const fifo = path.join(dir, name);
  execFileSync("mkfifo", [fifo]);
  fifos.push(fifo);
  return fifo;
}

/** Opens each FIFO's write end, so a read that did block returns and no worker stays parked. */
function release(): void {
  for (const fifo of fifos) {
    try {
      fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
    } catch {
      // Nobody is reading it: nothing to release.
    }
  }
}

async function outcome(read: Promise<unknown>): Promise<string> {
  return await Promise.race([
    read.then(
      () => "read",
      (error: Error & { code?: string }) => `refused: ${error.code ?? error.message}`,
    ),
    sleep(3000).then(() => "hung"),
  ]);
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fs-safe-fifo-")));
  fifos = [];
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, "state"));
});

afterEach(() => {
  vi.restoreAllMocks();
  release();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a FIFO named as a file to read", () => {
  it.each([
    [
      "the protected media read",
      (file: string) => readLocalMediaWithinRoots({ filePath: file, localRoots: [dir], maxBytes: 1024 }),
    ],
    ["the plain safe read", (file: string) => readLocalFileSafely({ filePath: file })],
  ])("is refused at once by %s", async (_name, read) => {
    expect(await outcome(read(mkfifo("pipe.txt")))).toMatch(/^refused/);
  });

  it("leaves the gateway's other file work running when four are named at once", async () => {
    const plain = path.join(dir, "plain.txt");
    fs.writeFileSync(plain, "x");
    const reads = [0, 1, 2, 3].map((index) =>
      readLocalMediaWithinRoots({ filePath: mkfifo(`pipe${index}.txt`), localRoots: [dir], maxBytes: 1024 }).catch(
        () => undefined,
      ),
    );
    await sleep(500);
    const unrelated = await Promise.race([fsp.stat(plain).then(() => "done"), sleep(3000).then(() => "hung")]);
    release();
    await Promise.all(reads);
    expect(unrelated).toBe("done");
  }, 15_000);

  it("is refused without waiting when it is swapped in after the type check", async () => {
    const fifo = mkfifo("swapped.txt");
    const plain = path.join(dir, "plain.txt");
    fs.writeFileSync(plain, "x");
    const regular = await fsp.lstat(plain);
    const lstat = fsp.lstat.bind(fsp);
    // The check sees the regular file that was there; the open meets the FIFO.
    vi.spyOn(fsp, "lstat").mockImplementation(async (target, options) =>
      target === fifo ? regular : await lstat(target, options),
    );
    expect(await outcome(readLocalFileSafely({ filePath: fifo }))).toMatch(/^refused/);
  });
});
