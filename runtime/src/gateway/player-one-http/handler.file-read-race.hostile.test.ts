/**
 * The two file reads, workspace-file and media-file, serve the file they
 * checked, not whatever its path names a moment later. Each resolved the real
 * path (`realFileWithin`), statted it, and opened it by name again to stream
 * it, so a folder on the way that an agent swapped for a link in between was
 * followed and a file outside the workspace or the media store was served (the
 * PowerPoint preview's gap, found in the plain reads on 2026-10-20). The file
 * is now opened once through the safe reader and served from that handle
 * (`open-file-response.ts`).
 *
 * The swap is made in the gap itself: `stat` is wrapped so the test replaces
 * the folder, or the file, right after the route's last check of the path, and
 * each case asserts the swap ran. Then the handle-served answer is held to what
 * the route answered before: ranges, validators, type, and no file left open.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as descriptorWalk } from "../../knowledge/memory-space-descriptor-walk.js";
import { buildWorkspaceFileEtag } from "../../workspaces/file-cache.js";

const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-read-race-ws-")));
const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-read-race-outside-")));
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-read-race-state-")));
const mediaDir = path.join(stateDir, "media");

/** Runs once, right after the route stats this path: the gap between its check and its open. */
const gap = vi.hoisted(() => ({
  path: undefined as string | undefined,
  swap: undefined as (() => void) | undefined,
  swapped: 0,
}));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return {
    ...actual,
    stat: (async (...args: Parameters<typeof actual.stat>) => {
      const result = await actual.stat(...args);
      if (gap.swap && args[0] === gap.path) {
        const swap = gap.swap;
        gap.swap = undefined;
        swap();
        gap.swapped += 1;
      }
      return result;
    }) as typeof actual.stat,
  };
});

vi.mock("../../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/manager.js")>();
  return {
    ...actual,
    workspaceGet: async (id: string) => (id === "ws-1" ? { id: "ws-1", localPath: workspaceDir } : null),
  };
});

const { jobsHttpHandler } = await import("./handler.js");

const RUNTIME_TOKEN = "runtime-shared-token-for-file-read-race-tests"; // secret-scan-ok: test fixture

const previous: Record<string, string | undefined> = {};

type Served = { status: number; headers: Record<string, unknown>; body: string };

const workspaceFile = (relative: string) =>
  `/__jobs__/workspace-file?${new URLSearchParams({ workspaceId: "ws-1", path: relative })}`;
const mediaFile = (relative: string) =>
  `/__jobs__/media-file?${new URLSearchParams({ path: path.join(mediaDir, relative) })}`;

async function get(url: string, headers: Record<string, string> = {}): Promise<Served> {
  const req = Readable.from([]) as unknown as Record<string, unknown>;
  req.method = "GET";
  req.url = url;
  req.headers = { authorization: `Bearer ${RUNTIME_TOKEN}`, ...headers };
  req.socket = { remoteAddress: "127.0.0.1" };
  const served: Served = { status: 0, headers: {}, body: "" };
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve) => {
    const res = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
      final(callback) {
        callback();
        resolve();
      },
    }) as Writable & Record<string, unknown>;
    res.headersSent = false;
    res.setHeader = () => {};
    res.writeHead = (status: number, written: Record<string, unknown> = {}) => {
      served.status = status;
      served.headers = written;
      return res;
    };
    const end = res.end.bind(res);
    res.end = ((chunk?: unknown) => {
      if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
        chunks.push(Buffer.from(chunk));
      }
      return end();
    }) as typeof res.end;
    void jobsHttpHandler(req as never, res as never);
  });
  await done;
  served.body = Buffer.concat(chunks).toString("utf8");
  return served;
}

function write(base: string, relative: string, content: string): string {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

/** This process's open descriptors (Linux), to see that no answer leaves a file open. */
function openDescriptors(): number {
  return fs.readdirSync("/proc/self/fd").length;
}

// Waits for the count to come down to `ceiling`. Something else in the worker
// (a socket or a watcher from an earlier case) may close a descriptor of its own
// meanwhile, so fewer than before is fine; more than before is a file left open.
async function settledDescriptors(ceiling: number): Promise<number> {
  for (let tries = 0; tries < 50 && openDescriptors() > ceiling; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return openDescriptors();
}

afterAll(() => {
  for (const dir of [stateDir, workspaceDir, outsideDir]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_GATEWAY_TOKEN"]) {
    previous[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture
  gap.path = undefined;
  gap.swap = undefined;
  gap.swapped = 0;
});

afterEach(() => {
  descriptorWalk.setDescriptorWalk(undefined);
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe.each([
  { route: "workspace-file", base: workspaceDir, url: workspaceFile, walk: true },
  { route: "workspace-file", base: workspaceDir, url: workspaceFile, walk: false },
  { route: "media-file", base: mediaDir, url: mediaFile, walk: true },
  { route: "media-file", base: mediaDir, url: mediaFile, walk: false },
])("on $route, a link swapped in after the route's check (descriptor walk: $walk)", ({ route, base, url, walk }) => {
  const tag = `${route}-${walk ? "walk" : "checked"}`;

  it.each([
    {
      what: "a folder on the way",
      setUp: (outsideText: string) => {
        write(base, `${tag}-folder/docs/report.txt`, "the report the route checked");
        write(outsideDir, `${tag}-elsewhere/report.txt`, outsideText);
        const folder = path.join(base, `${tag}-folder/docs`);
        return {
          relative: `${tag}-folder/docs/report.txt`,
          swap: () => {
            fs.renameSync(folder, `${folder}-moved`);
            fs.symlinkSync(path.join(outsideDir, `${tag}-elsewhere`), folder);
          },
        };
      },
    },
    {
      what: "the file itself",
      setUp: (outsideText: string) => {
        const file = write(base, `${tag}-file/report.txt`, "the report the route checked");
        const outside = write(outsideDir, `${tag}-outside-report.txt`, outsideText);
        return {
          relative: `${tag}-file/report.txt`,
          swap: () => {
            fs.rmSync(file);
            fs.symlinkSync(outside, file);
          },
        };
      },
    },
  ])("is not followed when it replaces $what", async ({ setUp }) => {
    descriptorWalk.setDescriptorWalk(walk);
    const outsideText = `OUTSIDE THE ROOT ${tag} ${Math.random()}`;
    const { relative, swap } = setUp(outsideText);
    gap.path = path.join(base, relative);
    gap.swap = swap;

    const served = await get(url(relative));

    expect(gap.swapped).toBe(1);
    expect(served.body).not.toContain(outsideText);
    expect(served.status).toBe(403);
  });
});

describe("a workspace file served from the handle it was opened by", () => {
  const relative = "served/ten-bytes.txt";
  let etag = "";

  beforeAll(() => {
    const file = write(workspaceDir, relative, "0123456789");
    const stats = fs.statSync(file);
    etag = buildWorkspaceFileEtag(stats.size, stats.mtimeMs);
  });

  it("answers the whole file with its length, type and validators", async () => {
    const served = await get(workspaceFile(relative));
    expect(served.status).toBe(200);
    expect(served.body).toBe("0123456789");
    expect(served.headers["Content-Length"]).toBe(10);
    expect(served.headers["Content-Type"]).toBe("text/plain; charset=utf-8");
    expect(served.headers["Accept-Ranges"]).toBe("bytes");
    expect(served.headers.ETag).toBe(etag);
  });

  it.each([
    { range: "bytes=2-5", body: "2345", contentRange: "bytes 2-5/10" },
    { range: "bytes=7-", body: "789", contentRange: "bytes 7-9/10" },
    { range: "bytes=-3", body: "789", contentRange: "bytes 7-9/10" },
  ])("answers $range with those bytes alone", async ({ range, body, contentRange }) => {
    const served = await get(workspaceFile(relative), { range });
    expect(served.status).toBe(206);
    expect(served.body).toBe(body);
    expect(served.headers["Content-Length"]).toBe(body.length);
    expect(served.headers["Content-Range"]).toBe(contentRange);
  });

  it("refuses a range past the end with 416", async () => {
    const served = await get(workspaceFile(relative), { range: "bytes=20-" });
    expect(served.status).toBe(416);
    expect(served.headers["Content-Range"]).toBe("bytes */10");
  });

  it("answers a revalidation with its ETag as unchanged", async () => {
    expect((await get(workspaceFile(relative), { "if-none-match": etag })).status).toBe(304);
    expect((await get(workspaceFile(relative), { "if-none-match": '"other"' })).status).toBe(200);
  });

  it.skipIf(process.platform !== "linux")("leaves no file open, whatever it answered", async () => {
    const before = openDescriptors();
    await get(workspaceFile(relative));
    await get(workspaceFile(relative), { range: "bytes=2-5" });
    await get(workspaceFile(relative), { range: "bytes=20-" });
    await get(workspaceFile(relative), { "if-none-match": etag });
    expect(await settledDescriptors(before)).toBeLessThanOrEqual(before);
  });
});

describe("a media file served from the handle it was opened by", () => {
  const relative = "inbound/voice-note.ogg";
  let etag = "";

  beforeAll(() => {
    const file = write(mediaDir, relative, "0123456789");
    const stats = fs.statSync(file);
    etag = buildWorkspaceFileEtag(stats.size, stats.mtimeMs);
  });

  it("answers the whole file with its type, its long cache life and validators", async () => {
    const served = await get(mediaFile(relative));
    expect(served.status).toBe(200);
    expect(served.body).toBe("0123456789");
    expect(served.headers["Content-Length"]).toBe(10);
    expect(served.headers["Content-Type"]).toBe("audio/ogg");
    expect(served.headers["Cache-Control"]).toBe("private, max-age=86400, immutable");
    expect(served.headers.ETag).toBe(etag);
  });

  it("answers a range with those bytes alone, so a player can seek", async () => {
    const served = await get(mediaFile(relative), { range: "bytes=4-6" });
    expect(served.status).toBe(206);
    expect(served.body).toBe("456");
    expect(served.headers["Content-Range"]).toBe("bytes 4-6/10");
  });

  it("answers a revalidation with its ETag as unchanged", async () => {
    expect((await get(mediaFile(relative), { "if-none-match": etag })).status).toBe(304);
  });
});
