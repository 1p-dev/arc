/**
 * "Download as PDF" (`/__jobs__/workspace-pdf`, workspace-pdf-route.ts): who may
 * start a conversion, the files it will read, the limits each conversion runs
 * under, that it cleans up after itself, and that a print document converts
 * with only its own signed assets.
 *
 * The Chromium cases run against the real browser this host resolves, and are
 * skipped, saying so, on a host without one; the LibreOffice case likewise.
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import JSZip from "jszip";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-route-ws-")));
const otherWorkspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-route-other-")));
const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-route-outside-")));
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-route-state-")));
// The managed temp root, where the production route makes its work directories, kept in this test's own tree.
const managedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-route-managed-")));

vi.mock("../../infra/managed-temp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/managed-temp.js")>();
  return {
    ...actual,
    resolveManagedPlayerOneTmpDir: () => managedRoot,
    createManagedTempDir: async (prefix: string) => fs.mkdtempSync(path.join(managedRoot, `${prefix}-`)),
  };
});

vi.mock("../../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/manager.js")>();
  const roots: Record<string, string> = { "ws-1": workspaceDir, "ws-2": otherWorkspaceDir };
  return {
    ...actual,
    workspaceGet: async (id: string) => (roots[id] ? { id, localPath: roots[id] } : null),
  };
});

const RUNTIME_TOKEN = "runtime-shared-token-for-pdf-tests"; // secret-scan-ok: test fixture
const READER = { id: "device-reader", token: "device-reader-token-for-pdf-tests" }; // secret-scan-ok: test fixture
const APPROVER = { id: "device-approver", token: "device-approver-token-for-pdf-tests" }; // secret-scan-ok: test fixture

const previousEnv = {
  state: process.env.PLAYER_ONE_STATE_DIR,
  token: process.env.PLAYER_ONE_GATEWAY_TOKEN,
  browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,
};
// The test setup gives each run a home of its own, where Playwright's registry is empty; a development box keeps
// its browsers under the real user's home, and the image has its own under /opt.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(os.userInfo().homedir, ".cache", "ms-playwright");
process.env.PLAYER_ONE_STATE_DIR = stateDir;
process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture

const { jobsHttpHandler } = await import("./handler.js");
const { createWorkspacePdfRoute, defaultWorkspacePdfDeps, DEFAULT_WORKSPACE_PDF_LIMITS } =
  await import("./workspace-pdf-route.js");
const { resolvePdfChromium } = await import("../../workspaces/pdf-export/chromium-pdf.runtime.js");
const { extractPdfContent } = await import("../../media/pdf-extract.js");
const { officeModulesOf, resolveSystemSoffice } = await import("../../infra/system-soffice.js");

/** Directories a test makes on the way, removed at the end. */
const scratch: string[] = [];
function scratchDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/**
 * A picture of a size nothing else in a print PDF has: Chromium draws a picture it could not load as a 14 by 16
 * icon, so the PDF holding an image proves nothing, and holding this one's 37 by 23 proves it was served.
 */
const PICTURE = await sharp({ create: { width: 37, height: 23, channels: 3, background: { r: 200, g: 30, b: 90 } } })
  .png()
  .toBuffer();
const holdsPicture = (pdf: Buffer) => pdf.toString("latin1").includes("/Width 37");

type Answer = { status: number; headers: Record<string, unknown>; body: Buffer };
type Handler = (req: never, res: never) => Promise<unknown>;

function pairedDevice(id: string, token: string, scopes: string[]) {
  return {
    deviceId: id,
    publicKey: `${id}-key`,
    role: "operator",
    roles: ["operator"],
    scopes,
    tokens: { operator: { token, role: "operator", scopes, createdAtMs: 1 } },
    createdAtMs: 1,
    approvedAtMs: 1,
  };
}

async function call(options: {
  method: string;
  url?: string;
  headers?: Record<string, string>;
  body?: unknown;
  handler?: Handler;
}): Promise<Answer> {
  const raw =
    options.body === undefined
      ? []
      : [Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body))];
  const req = Readable.from(raw) as unknown as Record<string, unknown>;
  req.method = options.method;
  req.url = options.url ?? "/__jobs__/workspace-pdf";
  req.headers = { "content-type": "application/json", ...options.headers };
  req.socket = { remoteAddress: "127.0.0.1" };
  const answer: Answer = { status: 0, headers: {}, body: Buffer.alloc(0) };
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve) => {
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
    res.writeHead = (status: number, headers: Record<string, unknown> = {}) => {
      answer.status = status;
      answer.headers = headers;
      return res;
    };
    const end = res.end.bind(res);
    res.end = ((chunk?: unknown) => {
      if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
        chunks.push(Buffer.from(chunk));
      }
      return end();
    }) as typeof res.end;
    const handler = options.handler ?? (jobsHttpHandler as unknown as Handler);
    void handler(req as never, res as never);
  });
  answer.body = Buffer.concat(chunks);
  return answer;
}

const asRuntime = { authorization: `Bearer ${RUNTIME_TOKEN}` };

/** A workspace-file link signed with the runtime token, as the UI signs one with its device token. */
function signedLink(workspaceId: string, relative: string): string {
  const expires = Math.floor(Date.now() / 1000) + 600;
  const sig = createHmac("sha256", RUNTIME_TOKEN).update(`${expires}:${workspaceId}:${relative}`).digest("hex");
  return `https://instance.example/__jobs__/workspace-file?${new URLSearchParams({ workspaceId, path: relative, expires: String(expires), sig })}`;
}

function write(base: string, relative: string, content: string | Buffer): string {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

async function pdfText(pdf: Buffer): Promise<string> {
  return (await extractPdfContent({ buffer: pdf, maxPages: 20, maxPixels: 1, minTextChars: 0 })).text;
}

/** The work directories the production route left in the managed temp root. */
function leftoverWorkDirs(): string[] {
  return fs.readdirSync(managedRoot).filter((name) => name.startsWith("workspace-pdf-"));
}

/** A LibreOffice laid out as Debian lays it out, with only the applications named. */
function fakeOffice(modules: string[], script = "#!/bin/sh\nexit 0\n"): string {
  const root = scratchDir("pdf-route-lo-");
  const soffice = write(root, "program/soffice", script);
  fs.chmodSync(soffice, 0o755);
  for (const module of modules) {
    write(root, `share/registry/${module}.xcd`, "<xcd/>");
  }
  return soffice;
}

/** The route with the production converters, a test work root and the given changes. */
function routeWith(changes: Partial<ReturnType<typeof defaultWorkspacePdfDeps>> = {}) {
  const workRoot = scratchDir("pdf-route-work-");
  const deps = {
    ...defaultWorkspacePdfDeps({
      authorize: () => true,
      signedAsset: () => null,
      workspaceRoot: async (id: string) => (id === "ws-1" ? workspaceDir : null),
    }),
    createWorkDir: async () => fs.mkdtempSync(path.join(workRoot, "run-")),
    ...changes,
  };
  return { handler: createWorkspacePdfRoute(deps) as unknown as Handler, workRoot };
}

beforeAll(() => {
  write(
    stateDir,
    "devices/paired.json",
    JSON.stringify({
      [READER.id]: pairedDevice(READER.id, READER.token, ["operator.read"]),
      [APPROVER.id]: pairedDevice(APPROVER.id, APPROVER.token, ["operator.approvals"]),
    }),
  );
  write(workspaceDir, "notes.md", "# Quarterly notes\n\nsentinel-alpha\n");
  write(workspaceDir, "pictures/chart.png", PICTURE);
  write(otherWorkspaceDir, "theirs.png", PICTURE);
  write(outsideDir, "outside.png", PICTURE);
  write(outsideDir, "outside.html", "<p>outside-secret</p>");
  fs.symlinkSync(path.join(outsideDir, "outside.png"), path.join(workspaceDir, "linked-out.png"));
  fs.symlinkSync(path.join(outsideDir, "outside.html"), path.join(workspaceDir, "linked-out.md"));
  fs.symlinkSync(outsideDir, path.join(workspaceDir, "linked-folder"));
  fs.mkdirSync(path.join(workspaceDir, "a-folder.md"));
});

afterAll(() => {
  for (const dir of [workspaceDir, otherWorkspaceDir, outsideDir, stateDir, managedRoot, ...scratch]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const [name, value] of [
    ["PLAYER_ONE_STATE_DIR", previousEnv.state],
    ["PLAYER_ONE_GATEWAY_TOKEN", previousEnv.token],
    ["PLAYWRIGHT_BROWSERS_PATH", previousEnv.browsers],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe("who may start a conversion", () => {
  it.each([
    ["no Authorization header", {}],
    ["an unknown bearer", { authorization: "Bearer not-a-token" }],
    ["a paired device without the read scope", { authorization: `Bearer ${APPROVER.token}` }],
  ])("refuses %s", async (_name, headers) => {
    expect((await call({ method: "GET", headers })).status).toBe(401);
    const post = await call({
      method: "POST",
      headers,
      body: { workspaceId: "ws-1", path: "notes.md", html: "<p>x</p>" },
    });
    expect(post.status).toBe(401);
  });

  it("refuses a caller holding only a signed link to the file, as an agent might", async () => {
    const link = new URL(signedLink("ws-1", "notes.md"));
    const url = `/__jobs__/workspace-pdf${link.search}`;
    expect((await call({ method: "GET", url })).status).toBe(401);
    const post = await call({ method: "POST", url, body: { workspaceId: "ws-1", path: "notes.md", html: "<p>x</p>" } });
    expect(post.status).toBe(401);
  });

  it("answers the runtime token and a paired device's operator token with what converts here", async () => {
    for (const authorization of [`Bearer ${RUNTIME_TOKEN}`, `Bearer ${READER.token}`]) {
      const answer = await call({ method: "GET", headers: { authorization } });
      expect(answer.status).toBe(200);
      const capabilities = JSON.parse(answer.body.toString("utf8")) as {
        document: { available: boolean };
        office: Record<string, { available: boolean; needs?: string }>;
      };
      expect(typeof capabilities.document.available).toBe("boolean");
      expect(Object.keys(capabilities.office)).toEqual(
        expect.arrayContaining([".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".rtf"]),
      );
    }
  });
});

describe("the file a conversion reads", () => {
  it.each([
    ["a path out of the workspace", "../outside.md", [403]],
    ["an absolute path", "/etc/passwd", [403, 404]],
    ["a path that climbs out after descending", "pictures/../../outside.md", [403]],
    ["percent-encoded traversal, which is a name here", "..%2Foutside.md", [404]],
    ["a backslash traversal, which is a name on POSIX", "..\\outside.md", [403, 404]],
    ["a symlink out of the workspace", "linked-out.md", [403]],
    ["a file under a symlinked folder", "linked-folder/outside.html", [403]],
    ["a folder", "a-folder.md", [400]],
    ["a missing file", "nothing-here.md", [404]],
  ])("refuses %s", async (_name, relative, statuses) => {
    const answer = await call({
      method: "POST",
      headers: asRuntime,
      body: { workspaceId: "ws-1", path: relative, html: "<p>x</p>" },
    });
    expect(statuses).toContain(answer.status);
  });

  it("refuses an unknown workspace and a malformed request", async () => {
    expect(
      (await call({ method: "POST", headers: asRuntime, body: { workspaceId: "ws-9", path: "notes.md", html: "x" } }))
        .status,
    ).toBe(404);
    expect((await call({ method: "POST", headers: asRuntime, body: { workspaceId: "ws-1" } })).status).toBe(400);
    expect((await call({ method: "POST", headers: asRuntime, body: "not json" })).status).toBe(400);
    expect(
      (
        await call({
          method: "POST",
          headers: asRuntime,
          body: { workspaceId: "ws-1", path: "notes.md", paper: "tabloid" },
        })
      ).status,
    ).toBe(400);
  });

  it("does not convert a PDF, which downloads as it is", async () => {
    write(workspaceDir, "already.pdf", "%PDF-1.7\n");
    const answer = await call({
      method: "POST",
      headers: asRuntime,
      body: { workspaceId: "ws-1", path: "already.pdf" },
    });
    expect(answer.status).toBe(400);
  });
});

const chromium = resolvePdfChromium();
const withChromium = chromium ? describe : describe.skip;

withChromium(
  `a print document, rendered by Chromium (${chromium ? "found" : "skipped: no Chromium on this host"})`,
  () => {
    it("converts to a PDF named after the file, with the document's own signed picture", async () => {
      const html = `<!DOCTYPE html><html><body><h1>Quarterly notes</h1><p>sentinel-alpha</p><img src="${signedLink("ws-1", "pictures/chart.png")}"></body></html>`;
      const answer = await call({
        method: "POST",
        headers: asRuntime,
        body: { workspaceId: "ws-1", path: "notes.md", html },
      });
      expect(answer.status).toBe(200);
      expect(answer.headers["Content-Type"]).toBe("application/pdf");
      expect(String(answer.headers["Content-Disposition"])).toContain('attachment; filename="notes.pdf"');
      expect(answer.body.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(await pdfText(answer.body)).toContain("sentinel-alpha");
      expect(holdsPicture(answer.body)).toBe(true);
      expect(leftoverWorkDirs()).toEqual([]);
    }, 60_000);

    it("answers no asset but the document's own signed ones, and reads nothing outside the workspace", async () => {
      const outsidePage = path.join(outsideDir, "outside.html");
      const html = [
        "<!DOCTYPE html><html><body><p>hostile-assets</p>",
        // Unsigned, signed for another workspace, signed for a path out of this one, a symlink out, a metadata address, a local file.
        `<img src="https://instance.example/__jobs__/workspace-file?workspaceId=ws-1&path=pictures%2Fchart.png">`,
        `<img src="${signedLink("ws-2", "theirs.png")}">`,
        `<img src="${signedLink("ws-1", `../${path.basename(outsideDir)}/outside.png`)}">`,
        `<img src="${signedLink("ws-1", "linked-out.png")}">`,
        `<img src="${signedLink("ws-1", "linked-folder/outside.png")}">`,
        '<img src="http://169.254.169.254/latest/meta-data/x.png">',
        `<iframe src="file://${outsidePage}"></iframe>`,
        `<iframe src="${signedLink("ws-1", "linked-out.md")}"></iframe>`,
        "</body></html>",
      ].join("");
      const answer = await call({
        method: "POST",
        headers: asRuntime,
        body: { workspaceId: "ws-1", path: "notes.md", html },
      });
      expect(answer.status).toBe(200);
      const text = await pdfText(answer.body);
      expect(text).toContain("hostile-assets");
      expect(text).not.toContain("outside-secret");
      expect(holdsPicture(answer.body)).toBe(false);
    }, 60_000);
  },
);

describe("the limits a conversion runs under", () => {
  it("refuses a print document over the size limit, before any converter runs", async () => {
    const renderHtml = vi.fn();
    const { handler } = routeWith({
      limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, maxHtmlBytes: 1000 },
      chromiumPath: async () => "/fake/chromium",
      renderHtml,
    });
    const answer = await call({
      handler,
      method: "POST",
      body: { workspaceId: "ws-1", path: "notes.md", html: "x".repeat(2000) },
    });
    expect(answer.status).toBe(413);
    expect(renderHtml).not.toHaveBeenCalled();
  });

  it("refuses a request body over the size limit", async () => {
    const { handler } = routeWith({ limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, maxBodyBytes: 500 } });
    const answer = await call({
      handler,
      method: "POST",
      body: { workspaceId: "ws-1", path: "notes.md", html: "x".repeat(2000) },
    });
    expect(answer.status).toBe(413);
  });

  it("refuses an Office file over the size limit, before LibreOffice runs", async () => {
    write(workspaceDir, "big.docx", Buffer.alloc(4096, 1));
    const convertOffice = vi.fn();
    const soffice = fakeOffice(["writer"]);
    const { handler } = routeWith({
      limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, maxSourceBytes: 1024 },
      sofficePath: () => soffice,
      convertOffice,
    });
    const answer = await call({ handler, method: "POST", body: { workspaceId: "ws-1", path: "big.docx" } });
    expect(answer.status).toBe(413);
    expect(convertOffice).not.toHaveBeenCalled();
  });

  it("holds a PowerPoint deck to the same size limit, read once into its own copy", async () => {
    write(workspaceDir, "big.pptx", Buffer.alloc(4096, 1));
    const convertOffice = vi.fn();
    const soffice = fakeOffice(["impress"]);
    const { handler } = routeWith({
      limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, maxSourceBytes: 1024 },
      sofficePath: () => soffice,
      convertOffice,
    });
    const answer = await call({ handler, method: "POST", body: { workspaceId: "ws-1", path: "big.pptx" } });
    expect(answer.status).toBe(413);
    expect(convertOffice).not.toHaveBeenCalled();
  });

  it("stops a render at its deadline, answers 504, and removes the work directory only once the renderer has stopped", async () => {
    const { handler, workRoot } = routeWith({
      limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, documentTimeoutMs: 100 },
      chromiumPath: async () => "/fake/chromium",
      renderHtml: (input) =>
        new Promise<Buffer>((_resolve, reject) => {
          input.signal.addEventListener("abort", () => {
            // A browser still closing writes into its profile; the directory must outlive that.
            setTimeout(() => {
              fs.mkdirSync(input.workDir, { recursive: true });
              fs.writeFileSync(path.join(input.workDir, "late-write"), "x");
              reject(input.signal.reason);
            }, 50);
          });
        }),
    });
    const answer = await call({
      handler,
      method: "POST",
      body: { workspaceId: "ws-1", path: "notes.md", html: "<p>x</p>" },
    });
    expect(answer.status).toBe(504);
    expect(fs.readdirSync(workRoot)).toEqual([]);
  });

  it("kills LibreOffice's whole process group at the deadline and leaves no work directory", async () => {
    const pidFile = path.join(scratchDir("pdf-route-pid-"), "pids");
    // The wrapper starts a child, as soffice starts soffice.bin, and both would outlive a signal to the wrapper alone.
    const soffice = fakeOffice(
      ["writer"],
      `#!/bin/sh\nsleep 30 &\necho $! >> ${pidFile}\necho $$ >> ${pidFile}\nwait\n`,
    );
    write(workspaceDir, "slow.docx", "not really a document");
    const { handler, workRoot } = routeWith({
      limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, officeTimeoutMs: 300 },
      sofficePath: () => soffice,
    });
    const answer = await call({ handler, method: "POST", body: { workspaceId: "ws-1", path: "slow.docx" } });
    expect(answer.status).toBe(504);
    expect(fs.readdirSync(workRoot)).toEqual([]);
    const pids = fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });

  it("turns a conversion away while the most allowed are running", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { handler } = routeWith({
      limits: { ...DEFAULT_WORKSPACE_PDF_LIMITS, maxConcurrent: 1 },
      chromiumPath: async () => "/fake/chromium",
      renderHtml: async () => {
        await held;
        return Buffer.from("%PDF-1.7\n");
      },
    });
    const body = { workspaceId: "ws-1", path: "notes.md", html: "<p>x</p>" };
    const first = call({ handler, method: "POST", body });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await call({ handler, method: "POST", body });
    expect(second.status).toBe(503);
    expect(second.headers["Retry-After"]).toBe("5");
    release();
    expect((await first).status).toBe(200);
  });
});

describe("an Office file", () => {
  it("converts a copy in its own work directory, never the workspace file itself, and names the PDF after the file", async () => {
    write(workspaceDir, "minutes.odt", "the minutes");
    const seen = path.join(scratchDir("pdf-route-seen-"), "source");
    // Records the file it was handed and writes the PDF LibreOffice would, where LibreOffice would.
    const soffice = fakeOffice(
      ["writer"],
      [
        "#!/bin/sh",
        'outdir=""; previous=""',
        'for argument in "$@"; do',
        '  if [ "$previous" = "--outdir" ]; then outdir="$argument"; fi',
        '  previous="$argument"; source="$argument"',
        "done",
        `echo "$source" > '${seen}'`,
        "printf '%%PDF-1.7 fake\\n' > \"$outdir/document.pdf\"",
        "",
      ].join("\n"),
    );
    const { handler, workRoot } = routeWith({ sofficePath: () => soffice });
    const answer = await call({ handler, method: "POST", body: { workspaceId: "ws-1", path: "minutes.odt" } });
    expect(answer.status).toBe(200);
    expect(String(answer.headers["Content-Disposition"])).toContain('attachment; filename="minutes.pdf"');
    expect(answer.body.toString("latin1")).toBe("%PDF-1.7 fake\n");
    const source = fs.readFileSync(seen, "utf8").trim();
    expect(source.startsWith(workRoot)).toBe(true);
    expect(path.basename(source)).toBe("document.odt");
    expect(fs.readdirSync(workRoot)).toEqual([]);
  });

  it("does not follow a link swapped in for the deck after the route located it", async () => {
    // The gap the PowerPoint preview had (adversarial review, 2026-10-20): the path is checked, then read a moment
    // later. Here the read goes through the safe reader, so the swapped-in link is refused, never converted.
    const deck = write(workspaceDir, "swapped/board.pptx", "the deck the route located");
    const outsideDeck = write(outsideDir, "swapped-outside.pptx", "outside-deck-text");
    const soffice = fakeOffice(
      ["impress"],
      [
        "#!/bin/sh",
        'outdir=""; previous=""',
        'for argument in "$@"; do',
        '  if [ "$previous" = "--outdir" ]; then outdir="$argument"; fi',
        '  previous="$argument"; source="$argument"',
        "done",
        '{ printf \'%%PDF-1.7 from\\n\'; cat "$source"; } > "$outdir/document.pdf"',
        "",
      ].join("\n"),
    );
    let swapped = false;
    // The converters are looked up after the file is located and before it is read: the gap, as a hook.
    const { handler } = routeWith({
      sofficePath: () => {
        if (!swapped) {
          swapped = true;
          fs.rmSync(deck);
          fs.symlinkSync(outsideDeck, deck);
        }
        return soffice;
      },
    });
    const answer = await call({ handler, method: "POST", body: { workspaceId: "ws-1", path: "swapped/board.pptx" } });
    expect(swapped).toBe(true);
    expect(answer.body.toString("latin1")).not.toContain("outside-deck-text");
    expect(answer.status).toBe(404);
  });

  it("says which LibreOffice application is missing, on a host without it", async () => {
    write(workspaceDir, "report.docx", "a document");
    const soffice = fakeOffice(["impress", "draw"]);
    const { handler } = routeWith({ sofficePath: () => soffice });
    const answer = await call({ handler, method: "POST", body: { workspaceId: "ws-1", path: "report.docx" } });
    expect(answer.status).toBe(503);
    expect(answer.body.toString("utf8")).toBe("LibreOffice Writer is not installed on this host");
    const capabilities = JSON.parse((await call({ handler, method: "GET" })).body.toString("utf8")) as {
      office: Record<string, { available: boolean; needs?: string }>;
    };
    expect(capabilities.office[".docx"]).toEqual({ available: false, needs: "LibreOffice Writer" });
    expect(capabilities.office[".odp"]).toEqual({ available: true });
  });

  const soffice = resolveSystemSoffice();
  const hasWriter = soffice !== undefined && officeModulesOf(soffice).writer;
  (hasWriter ? it : it.skip)(
    `converts a docx with LibreOffice (${hasWriter ? "Writer found" : "skipped: LibreOffice Writer is not installed on this host"})`,
    async () => {
      const zip = new JSZip();
      zip.file(
        "[Content_Types].xml",
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      );
      zip.file(
        "_rels/.rels",
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      );
      zip.file(
        "word/document.xml",
        '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>sentinel-docx</w:t></w:r></w:p></w:body></w:document>',
      );
      write(workspaceDir, "letter.docx", await zip.generateAsync({ type: "nodebuffer" }));
      const answer = await call({
        method: "POST",
        headers: asRuntime,
        body: { workspaceId: "ws-1", path: "letter.docx" },
      });
      expect(answer.status).toBe(200);
      expect(String(answer.headers["Content-Disposition"])).toContain('filename="letter.pdf"');
      expect(answer.body.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(await pdfText(answer.body)).toContain("sentinel-docx");
      expect(leftoverWorkDirs()).toEqual([]);
    },
    120_000,
  );
});
