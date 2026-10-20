import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

// Counts the work directories the service makes: one is made only when a deck
// is copied for conversion, so the count is how many times a request fell
// through the cache to a copy. The real mkdtemp still runs, unless `failNext`
// asks for that many work-directory creations to fail as a full volume would.
const mkdtempCalls = vi.hoisted(() => ({ count: 0, failNext: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    default: actual,
    mkdtemp: ((...args: Parameters<typeof actual.mkdtemp>) => {
      if (typeof args[0] === "string" && basename(args[0] as string).startsWith(".work-")) {
        mkdtempCalls.count += 1;
        if (mkdtempCalls.failNext > 0) {
          mkdtempCalls.failNext -= 1;
          return Promise.reject(
            Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
          );
        }
      }
      return (actual.mkdtemp as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.mkdtemp,
  };
});

import type { PptxPreviewRunner } from "../../runtime/src/workspaces/pptx-preview.js";
import { resolveStateDir } from "../../runtime/src/config/paths.js";

const { createPptxPreviewService, resolvePptxPreviewCacheRoot } =
  await import("../../runtime/src/workspaces/pptx-preview.js");

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  mkdtempCalls.count = 0;
  mkdtempCalls.failNext = 0;
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function deckRoot(
  content = "editable deck",
): Promise<{ root: string; input: string; cacheRoot: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pptx-cache-test-")));
  tempRoots.push(base);
  const root = join(base, "workspace");
  await mkdir(root);
  const input = join(root, "deck.pptx");
  await writeFile(input, content);
  return { root, input, cacheRoot: join(base, "cache") };
}

/**
 * A clock a minute ahead, so a deck written by the test a moment ago counts as
 * settled under the racy-clean rule and its identity is remembered.
 */
const settledClock = () => Date.now() + 60_000;

function producingRunner(): ReturnType<typeof vi.fn<PptxPreviewRunner>> {
  return vi.fn<PptxPreviewRunner>(async (_executable, args) => {
    const outDir = args[args.indexOf("--outdir") + 1];
    const source = args[args.length - 1];
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, `${basename(source, extname(source))}.pdf`), "%PDF-1.7 preview");
  });
}

/** A runner that reports when it has started and waits to be released, so a conversion can be held open. */
function gatedRunner(): {
  runner: ReturnType<typeof vi.fn<PptxPreviewRunner>>;
  started: Promise<void>;
  release: () => void;
} {
  let signalStarted = () => {};
  const started = new Promise<void>((resolve) => (signalStarted = resolve));
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = vi.fn<PptxPreviewRunner>(async (_executable, args) => {
    const outDir = args[args.indexOf("--outdir") + 1];
    const source = args[args.length - 1];
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, `${basename(source, extname(source))}.pdf`), "%PDF-1.7 preview");
    signalStarted();
    await gate;
  });
  return { runner, started, release };
}

describe("the PowerPoint preview does not copy a deck it has already converted", () => {
  it("copies once for the first request and serves later requests for the same bytes from the cache", async () => {
    const { root, input, cacheRoot } = await deckRoot("deck bytes");
    const runner = producingRunner();
    const service = createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot,
      runner,
      now: settledClock,
    });

    const first = await service.renderPdf({ root, path: input });
    expect(first.kind).toBe("pdf");
    expect(runner).toHaveBeenCalledTimes(1);
    expect(mkdtempCalls.count).toBe(1);

    // Four more requests, as a PDF viewer's Range requests and a revalidation would be.
    for (let i = 0; i < 4; i += 1) {
      expect(await service.renderPdf({ root, path: input })).toEqual(first);
    }
    expect(runner).toHaveBeenCalledTimes(1);
    // No further work directory: the deck was never copied again.
    expect(mkdtempCalls.count).toBe(1);
  });

  it("copies again when the deck is rewritten in place with its size and modification time kept", async () => {
    // What ctime protects: same length, mtime set back, so only ctime tells the bytes apart.
    const { root, input, cacheRoot } = await deckRoot("version one");
    const service = createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot,
      runner: producingRunner(),
      now: settledClock,
    });
    const first = await service.renderPdf({ root, path: input });
    expect(mkdtempCalls.count).toBe(1);
    const kept = await stat(input);
    await writeFile(input, "version two");
    await utimes(input, kept.atime, kept.mtime);
    expect((await stat(input)).size).toBe(kept.size);
    const second = await service.renderPdf({ root, path: input });
    expect(mkdtempCalls.count).toBe(2);
    expect(second.kind === "pdf" && first.kind === "pdf" && second.key !== first.key).toBe(true);
  });
});

describe("the PowerPoint preview remembers a deck only once it has settled (racy clean)", () => {
  it("copies a deck written a moment ago again on the next request, rather than trusting its identity", async () => {
    // The real clock: the deck's ctime is within the margin of the copy's end, so the identity is not remembered
    // and a same-size rewrite in the same coarse clock tick (Linux before 6.13) could not keep its old PDF.
    const { root, input, cacheRoot } = await deckRoot("written just now");
    const service = createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot,
      runner: producingRunner(),
    });
    const first = await service.renderPdf({ root, path: input });
    const second = await service.renderPdf({ root, path: input });
    expect(second).toEqual(first);
    // Two copies: the second request did not take the fresh identity on trust (it still found the cached PDF).
    expect(mkdtempCalls.count).toBe(2);
  });
});

describe("the PowerPoint preview caps concurrent conversions", () => {
  it("refuses a second distinct conversion while one is running, so a rewrite flood cannot start many at once", async () => {
    const a = await deckRoot("deck A bytes");
    const b = await deckRoot("deck B bytes");
    const { runner, started, release } = gatedRunner();
    // One service, one cap of one, two workspaces.
    const service = createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot: a.cacheRoot,
      maxConcurrent: 1,
      runner,
    });

    const first = service.renderPdf({ root: a.root, path: a.input });
    await started; // the slot is taken and A is mid-conversion

    await expect(service.renderPdf({ root: b.root, path: b.input })).rejects.toThrow(
      /converting at once/,
    );

    release();
    expect((await first).kind).toBe("pdf");
    // With the slot free again, B converts.
    expect((await service.renderPdf({ root: b.root, path: b.input })).kind).toBe("pdf");
  });

  it("shares one copy and conversion across concurrent requests for the same deck", async () => {
    const { root, input, cacheRoot } = await deckRoot("one deck, many readers");
    const { runner, started, release } = gatedRunner();
    const service = createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot,
      maxConcurrent: 1,
      runner,
    });

    const requests = [0, 1, 2, 3, 4].map(() => service.renderPdf({ root, path: input }));
    await started;
    release();
    const results = await Promise.all(requests);

    expect(new Set(results.map((r) => (r.kind === "pdf" ? r.key : r.kind))).size).toBe(1);
    expect(runner).toHaveBeenCalledTimes(1);
    // One work directory for the five concurrent requests: the copy was shared.
    expect(mkdtempCalls.count).toBe(1);
  });
});

describe("a conversion slot is given back when the work directory cannot be made", () => {
  it("still converts a cold deck after mkdtemp has failed as many times as there are slots", async () => {
    const decks = await Promise.all(
      ["deck one", "deck two", "deck three"].map((content) => deckRoot(content)),
    );
    const service = createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot: decks[0]!.cacheRoot,
      maxConcurrent: 2,
      runner: producingRunner(),
    });
    // The volume is full for the first two copies (ENOSPC), as an agent filling the state volume would make it.
    mkdtempCalls.failNext = 2;
    for (const deck of decks.slice(0, 2)) {
      await expect(service.renderPdf({ root: deck.root, path: deck.input })).rejects.toThrow(
        /ENOSPC/,
      );
    }
    // Space is back: a third, cold deck converts rather than finding both slots still taken.
    const third = decks[2]!;
    expect((await service.renderPdf({ root: third.root, path: third.input })).kind).toBe("pdf");
  });
});

describe("the preview cache is a gateway-only state path", () => {
  it("lives under the state dir's cache, not a media or agent-writable root", () => {
    const cacheRoot = resolvePptxPreviewCacheRoot();
    expect(cacheRoot).toBe(join(resolveStateDir(), "cache", "pptx-preview"));
  });
});

// A control so the mkdtemp counter is trustworthy: a cold deck does make a work directory.
describe("the work-directory counter", () => {
  it("counts a cold conversion", async () => {
    const { root, input, cacheRoot } = await deckRoot("cold");
    await createPptxPreviewService({
      sofficePath: "/opt/lo/soffice",
      cacheRoot,
      runner: producingRunner(),
    }).renderPdf({
      root,
      path: input,
    });
    expect(mkdtempCalls.count).toBe(1);
  });
});
