/**
 * The PowerPoint preview on the file route (`?preview=pdf`), attacked the way
 * the adversarial review of Download as PDF found it open (2026-10-20):
 *
 * - The route checked the deck's path and LibreOffice opened it by name a
 *   moment later, so a link an agent swapped in meanwhile was followed and a
 *   file outside the workspace was converted and shown.
 * - The conversion was cached under the path, size and modification time, so
 *   other bytes with the same three were answered with the first bytes' PDF.
 * - `preview` was outside the link's signature, so the holder of a link signed
 *   for the deck could ask for its conversion.
 *
 * Driven through the real handler and the real preview service; LibreOffice
 * is a shell script (PLAYER_ONE_SOFFICE_PATH) whose "PDF" carries the bytes it
 * was given, so a body shows what was converted. The swap happens in the gap
 * itself: the service is wrapped so the test replaces the deck, or the folder
 * above it, after the route has checked the path and before the service reads.
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { __testing as descriptorWalk } from "../../knowledge/memory-space-descriptor-walk.js";
import { signedFileLinkMessage } from "../../workspaces/signed-file-link.js";

const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pptx-preview-ws-")));
const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pptx-preview-outside-")));
const fixtureDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pptx-preview-fixture-")));

/** Runs in the gap between the route's check and the service's read, once. */
const gap = vi.hoisted(() => ({ swap: undefined as (() => void) | undefined, swapped: 0 }));

vi.mock("../../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/manager.js")>();
  return {
    ...actual,
    workspaceGet: async (id: string) => (id === "ws-1" ? { id: "ws-1", localPath: workspaceDir } : null),
  };
});

vi.mock("../../workspaces/pptx-preview.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/pptx-preview.js")>();
  return {
    ...actual,
    renderPowerPointPreviewPdf: (...args: Parameters<typeof actual.renderPowerPointPreviewPdf>) => {
      const swap = gap.swap;
      gap.swap = undefined;
      if (swap) {
        swap();
        gap.swapped += 1;
      }
      return actual.renderPowerPointPreviewPdf(...args);
    },
  };
});

const { jobsHttpHandler } = await import("./handler.js");

const RUNTIME_TOKEN = "runtime-shared-token-for-pptx-preview-tests"; // secret-scan-ok: test fixture
const conversions = path.join(fixtureDir, "conversions.log");
const fakeSoffice = path.join(fixtureDir, "soffice");
fs.writeFileSync(
  fakeSoffice,
  [
    "#!/bin/sh",
    // The source is the last argument; the PDF goes to the directory after --outdir.
    'outdir=""; previous=""',
    'for argument in "$@"; do',
    '  if [ "$previous" = "--outdir" ]; then outdir="$argument"; fi',
    '  previous="$argument"; source="$argument"',
    "done",
    `echo "$source" >> '${conversions}'`,
    'name=$(basename "$source")',
    `{ printf '%s\\n' '%PDF-1.7 converted from:'; cat "$source"; } > "$outdir/\${name%.*}.pdf"`,
    "",
  ].join("\n"),
);
fs.chmodSync(fakeSoffice, 0o755);

let stateDir = "";
let cacheEntriesBefore = new Set<string>();
const cacheDir = () => path.join(resolveManagedPlayerOneTmpDir(), "pptx-preview");
const previous: Record<string, string | undefined> = {};

type Served = { status: number; headers: Record<string, unknown>; body: string };

async function get(url: string, headers: Record<string, string> = {}): Promise<Served> {
  const req = Readable.from([]) as unknown as Record<string, unknown>;
  req.method = "GET";
  req.url = url;
  req.headers = headers;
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

const BEARER = { authorization: `Bearer ${RUNTIME_TOKEN}` };

function preview(relative: string): string {
  return `/__jobs__/workspace-file?${new URLSearchParams({ workspaceId: "ws-1", path: relative, preview: "pdf" })}`;
}

function write(base: string, relative: string, content: string): string {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

/** How many conversions the fake LibreOffice has run, across this file. */
function conversionCount(): number {
  return fs.existsSync(conversions) ? fs.readFileSync(conversions, "utf8").split("\n").filter(Boolean).length : 0;
}

beforeAll(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pptx-preview-state-")));
  cacheEntriesBefore = new Set(fs.existsSync(cacheDir()) ? fs.readdirSync(cacheDir()) : []);
});

afterAll(() => {
  // The default service caches into the real managed temp root; take back what these tests put there.
  if (fs.existsSync(cacheDir())) {
    for (const entry of fs.readdirSync(cacheDir())) {
      if (!cacheEntriesBefore.has(entry)) {
        fs.rmSync(path.join(cacheDir(), entry), { recursive: true, force: true });
      }
    }
  }
  for (const dir of [stateDir, workspaceDir, outsideDir, fixtureDir]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_GATEWAY_TOKEN", "PLAYER_ONE_SOFFICE_PATH"]) {
    previous[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture
  process.env.PLAYER_ONE_SOFFICE_PATH = fakeSoffice;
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
  { reader: "the descriptor walk", walk: true },
  { reader: "the checked-path read", walk: false },
])("a link swapped in after the check, read through $reader", ({ reader, walk }) => {
  const tag = walk ? "walk" : "checked";

  it.each([
    {
      what: "the deck",
      setUp: (secret: string) => {
        const deck = write(workspaceDir, `${tag}-deck/board.pptx`, "the deck the route checked");
        const outside = write(outsideDir, `${tag}-deck-secret.pptx`, secret);
        return {
          relative: `${tag}-deck/board.pptx`,
          swap: () => {
            fs.rmSync(deck);
            fs.symlinkSync(outside, deck);
          },
        };
      },
    },
    {
      what: "a folder above the deck",
      setUp: (secret: string) => {
        write(workspaceDir, `${tag}-folder/slides/board.pptx`, "the deck the route checked");
        write(outsideDir, `${tag}-folder-elsewhere/board.pptx`, secret);
        const folder = path.join(workspaceDir, `${tag}-folder/slides`);
        return {
          relative: `${tag}-folder/slides/board.pptx`,
          swap: () => {
            fs.renameSync(folder, `${folder}-moved`);
            fs.symlinkSync(path.join(outsideDir, `${tag}-folder-elsewhere`), folder);
          },
        };
      },
    },
  ])(`is not followed when it replaces $what (${reader})`, async ({ setUp }) => {
    descriptorWalk.setDescriptorWalk(walk);
    const secret = `OUTSIDE THE WORKSPACE ${tag} ${Math.random()}`;
    const { relative, swap } = setUp(secret);
    gap.swap = swap;
    const ranBefore = conversionCount();

    const served = await get(preview(relative), BEARER);

    expect(gap.swapped).toBe(1);
    expect(served.body).not.toContain(secret);
    expect(conversionCount()).toBe(ranBefore);
    expect(served.status).toBe(403);
  });
});

describe("the preview cache is keyed by the bytes read", () => {
  /** A whole second, so the time set is the time read back. */
  const KEPT_TIME = new Date("2026-10-01T09:00:00Z");

  it("converts a deck again when its bytes change and its size and modification time do not, under a new ETag", async () => {
    const deck = write(workspaceDir, "cache/rewritten.pptx", "deck version one, AAAA");
    fs.utimesSync(deck, KEPT_TIME, KEPT_TIME);
    const kept = fs.statSync(deck);

    const first = await get(preview("cache/rewritten.pptx"), BEARER);
    expect(first.status).toBe(200);
    expect(first.body).toContain("deck version one, AAAA");

    fs.writeFileSync(deck, "deck version two, BBBB");
    fs.utimesSync(deck, KEPT_TIME, KEPT_TIME);
    expect(fs.statSync(deck).size).toBe(kept.size);
    expect(fs.statSync(deck).mtimeMs).toBe(kept.mtimeMs);

    const second = await get(preview("cache/rewritten.pptx"), BEARER);
    expect(second.status).toBe(200);
    expect(second.body).toContain("deck version two, BBBB");
    expect(second.body).not.toContain("AAAA");
    expect(second.headers.ETag).not.toBe(first.headers.ETag);
  });

  it("does not answer a revalidation of the first bytes' ETag as unchanged once the bytes have changed", async () => {
    const deck = write(workspaceDir, "cache/revalidated.pptx", "revalidated one, CCCC");
    fs.utimesSync(deck, KEPT_TIME, KEPT_TIME);
    const first = await get(preview("cache/revalidated.pptx"), BEARER);
    expect(first.status).toBe(200);

    fs.writeFileSync(deck, "revalidated two, DDDD");
    fs.utimesSync(deck, KEPT_TIME, KEPT_TIME);
    const again = await get(preview("cache/revalidated.pptx"), {
      ...BEARER,
      "if-none-match": String(first.headers.ETag),
      "if-modified-since": String(first.headers["Last-Modified"]),
    });
    expect(again.status).toBe(200);
    expect(again.body).toContain("revalidated two, DDDD");
  });
});

describe("the preview is a grant of its own on a signed link", () => {
  const relative = "grant/quarterly.pptx";

  function signed(options: { signPreview: boolean; askPreview: boolean }): string {
    const expires = Math.floor(Date.now() / 1000) + 60 * 60;
    const message = signedFileLinkMessage({
      expires,
      workspaceId: "ws-1",
      path: relative,
      preview: options.signPreview ? "pdf" : null,
    });
    const query = new URLSearchParams({
      workspaceId: "ws-1",
      path: relative,
      expires: String(expires),
      sig: createHmac("sha256", RUNTIME_TOKEN).update(message).digest("hex"),
    });
    if (options.askPreview) {
      query.set("preview", "pdf");
    }
    return `/__jobs__/workspace-file?${query}`;
  }

  beforeEach(() => {
    write(workspaceDir, relative, "the quarterly deck");
  });

  it("refuses the preview to a link signed for reading the deck, which still reads the deck", async () => {
    expect((await get(signed({ signPreview: false, askPreview: true }))).status).toBe(401);
    const deck = await get(signed({ signPreview: false, askPreview: false }));
    expect(deck.status).toBe(200);
    expect(deck.body).toBe("the quarterly deck");
  });

  it("serves the preview to a link signed for it, and refuses that link the deck itself", async () => {
    const pdf = await get(signed({ signPreview: true, askPreview: true }));
    expect(pdf.status).toBe(200);
    expect(pdf.headers["Content-Type"]).toBe("application/pdf");
    expect(pdf.body).toContain("the quarterly deck");
    expect((await get(signed({ signPreview: true, askPreview: false }))).status).toBe(401);
  });

  it("refuses the preview to a legacy token link, which cannot carry the grant", async () => {
    const window = Math.floor(Date.now() / 1000 / 300);
    const token = createHmac("sha256", RUNTIME_TOKEN).update(`${window}:ws-1:${relative}`).digest("hex");
    const legacy = new URLSearchParams({ workspaceId: "ws-1", path: relative, token });
    expect((await get(`/__jobs__/workspace-file?${legacy}`)).status).toBe(200);
    legacy.set("preview", "pdf");
    expect((await get(`/__jobs__/workspace-file?${legacy}`)).status).toBe(401);
  });
});
