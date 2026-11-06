/**
 * The read limit holds on the bytes read, not only on the size at open (#92 review).
 *
 * The protected media read checked the file's size when it opened it and then
 * read to the end, so a file the agent grew in between was read whole, past
 * the limit. Here it grows during the containment re-check that runs between
 * the open and the read, which is exactly that window, made certain.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LIMIT = 1024 * 1024;

vi.mock("./local-media-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./local-media-access.js")>();
  return {
    ...actual,
    assertLocalMediaAllowed: async (...args: Parameters<typeof actual.assertLocalMediaAllowed>) => {
      await actual.assertLocalMediaAllowed(...args);
      if (args[0].endsWith("grows.bin")) {
        fs.truncateSync(args[0], 64 * LIMIT);
      }
    },
  };
});

const { readLocalMediaWithinRoots } = await import("./local-media-read.js");

let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "media-read-growth-")));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, "state"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the protected media read's limit", () => {
  it("refuses a file that grows past it after the open", async () => {
    const file = path.join(dir, "grows.bin");
    fs.writeFileSync(file, "small at open");
    // The outcome as text: a failing run must not hand the runner 64 MiB to print.
    const outcome = await readLocalMediaWithinRoots({ filePath: file, localRoots: [dir], maxBytes: LIMIT }).then(
      (bytes) => `read ${bytes.length} bytes`,
      (error: Error) => `refused: ${error.message}`,
    );
    expect(outcome).toMatch(/^refused: Media exceeds/);
  });

  it("reads a file of exactly the limit", async () => {
    const file = path.join(dir, "exact.bin");
    fs.writeFileSync(file, Buffer.alloc(LIMIT, 7));
    const bytes = await readLocalMediaWithinRoots({ filePath: file, localRoots: [dir], maxBytes: LIMIT });
    expect(bytes.length).toBe(LIMIT);
  });
});
