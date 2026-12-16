/**
 * Chunk 14 pin: `serve_file` -- the ephemeral URL store, its TTL arithmetic and
 * the HTTP handler that serves it.
 *
 * This module had NO suite at all: 381 lines carrying a token store, a public
 * unauthenticated HTTP route and an agent tool. The token IS the auth on that
 * route, so the TTL clamps and the expiry behaviour are a security boundary,
 * not a convenience. Written before the move, against the plugin implementation.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));

// The double names the module the code IMPORTS. serve-file is a runtime module
// now and reaches the managed tmp dir directly; a double of the old
// `player-one/plugin-sdk/infra-runtime` seam is inert against it, and the base64
// cases would silently write into the machine's real managed temp directory.
vi.mock("../../runtime/src/infra/managed-temp.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveManagedPlayerOneTmpDir: () => tmp.dir,
}));

// host-site owns the other half of the /__files__ namespace. These pins are
// about the ephemeral half, so the site dispatchers are doubled to decline.
vi.mock("../../runtime/src/agents/tools/host-site.js", () => ({
  tryServeMountedSite: vi.fn(async () => false),
  tryServeMountedSitePost: vi.fn(async () => false),
}));

import {
  createServeFileTool,
  getServedFile,
  listServedFiles,
  removeServedFile,
  serveBase64,
  serveFileHttpHandler,
  serveFilePath,
} from "../../runtime/src/agents/tools/serve-file.js";

let root: string;
let filePath: string;

function fakeRes() {
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, unknown>,
    body: "",
    ended: false,
    destroyed: false,
    writeHead(code: number, headers: Record<string, unknown>) {
      res.statusCode = code;
      res.headers = headers;
    },
    end(chunk?: string) {
      if (chunk) res.body += chunk;
      res.ended = true;
    },
    destroy() {
      res.destroyed = true;
    },
    on() {},
    once() {},
    emit() {},
    write() {
      return true;
    },
  };
  return res;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-file-"));
  tmp.dir = root;
  filePath = path.join(root, "report.pdf");
  fs.writeFileSync(filePath, "hello");
  // The store is a globalThis singleton; clear it so cases do not leak.
  delete (globalThis as Record<string, unknown>).__serveFileStore;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("serveFilePath", () => {
  it("mints a 32-hex token and guesses the type from the filename", () => {
    const entry = serveFilePath(filePath);
    expect(entry.token).toMatch(/^[0-9a-f]{32}$/);
    expect(entry.filename).toBe("report.pdf");
    expect(entry.contentType).toBe("application/pdf");
    expect(getServedFile(entry.token)).toEqual(entry);
  });

  it("defaults to a ten-minute life", () => {
    const entry = serveFilePath(filePath);
    expect(entry.expiresAt - entry.createdAt).toBe(10 * 60_000);
  });

  it("floors a short TTL at one minute rather than honouring it", () => {
    // A zero or negative TTL would otherwise mint a URL that is already dead.
    expect(minutes(serveFilePath(filePath, { ttlMinutes: 0 }))).toBe(1);
    expect(minutes(serveFilePath(filePath, { ttlMinutes: -5 }))).toBe(1);
  });

  it("caps at sixty minutes, which is the security-relevant end", () => {
    expect(minutes(serveFilePath(filePath, { ttlMinutes: 10_000 }))).toBe(60);
  });

  it("lets a caller raise the cap deliberately, and still clamps to it", () => {
    // Backup exports pass 24h; the cap moves, it does not disappear.
    expect(minutes(serveFilePath(filePath, { ttlMinutes: 600, maxTtlMinutes: 1440 }))).toBe(600);
    expect(minutes(serveFilePath(filePath, { ttlMinutes: 5000, maxTtlMinutes: 1440 }))).toBe(1440);
  });

  it("honours an explicit filename and content type over the guess", () => {
    const entry = serveFilePath(filePath, { filename: "qr.png", contentType: "image/png" });
    expect(entry.filename).toBe("qr.png");
    expect(entry.contentType).toBe("image/png");
  });

  function minutes(entry: { createdAt: number; expiresAt: number }): number {
    return Math.round((entry.expiresAt - entry.createdAt) / 60_000);
  }
});

describe("serveBase64", () => {
  it("writes into the managed tmp dir and serves what it wrote", () => {
    const entry = serveBase64(Buffer.from("png-bytes").toString("base64"), {
      contentType: "image/png",
      filename: "code.png",
    });
    expect(entry.filePath.startsWith(root)).toBe(true);
    expect(fs.readFileSync(entry.filePath, "utf-8")).toBe("png-bytes");
    expect(entry.contentType).toBe("image/png");
  });

  it("appends an extension only when the filename lacks one", () => {
    const withExt = serveBase64("AA==", { contentType: "image/png", filename: "a.png" });
    expect(path.basename(withExt.filePath).endsWith("a.png")).toBe(true);
    const without = serveBase64("AA==", { contentType: "image/png", filename: "b" });
    expect(path.basename(without.filePath).endsWith("b.png")).toBe(true);
  });
});

describe("expiry", () => {
  it("stops answering for an expired token and forgets it", () => {
    const entry = serveFilePath(filePath, { ttlMinutes: 1 });
    expect(getServedFile(entry.token)).toBeTruthy();
    vi.spyOn(Date, "now").mockReturnValue(entry.expiresAt + 1);
    expect(getServedFile(entry.token)).toBeUndefined();
    // Forgotten, not merely filtered: a second call cannot resurrect it.
    vi.spyOn(Date, "now").mockRestore();
    expect(getServedFile(entry.token)).toBeUndefined();
  });

  it("prunes expired entries out of the listing", () => {
    const live = serveFilePath(filePath, { ttlMinutes: 60 });
    const dying = serveFilePath(filePath, { ttlMinutes: 1 });
    vi.spyOn(Date, "now").mockReturnValue(dying.expiresAt + 1);
    expect(listServedFiles().map((e) => e.token)).toEqual([live.token]);
  });

  it("removeServedFile reports whether the token was there", () => {
    const entry = serveFilePath(filePath);
    expect(removeServedFile(entry.token)).toBe(true);
    expect(removeServedFile(entry.token)).toBe(false);
    expect(getServedFile(entry.token)).toBeUndefined();
  });
});

describe("the /__files__ HTTP handler", () => {
  it("serves a live token with its type, length and a no-store cache header", async () => {
    const entry = serveFilePath(filePath, { contentType: "application/pdf" });
    const res = fakeRes();
    await serveFileHttpHandler({ url: `/__files__/${entry.token}`, method: "GET", headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="report.pdf"',
      "Cache-Control": "no-cache, no-store",
      "Content-Length": 5,
    });
  });

  it("404s an unknown token without saying whether it ever existed", async () => {
    const res = fakeRes();
    await serveFileHttpHandler({ url: "/__files__/deadbeef", method: "GET", headers: {} }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe("File not found or expired");
  });

  it("404s a token whose file has gone from disk", async () => {
    const entry = serveFilePath(filePath);
    fs.rmSync(filePath);
    const res = fakeRes();
    await serveFileHttpHandler({ url: `/__files__/${entry.token}`, method: "GET", headers: {} }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe("File not found on disk");
  });

  it("404s a path outside the /__files__/<token> shape", async () => {
    const res = fakeRes();
    await serveFileHttpHandler({ url: "/elsewhere", method: "GET" }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe("Not found");
  });

  it("refuses POST with 405 and an Allow header -- ephemeral files are GET only", async () => {
    const entry = serveFilePath(filePath);
    const res = fakeRes();
    await serveFileHttpHandler({ url: `/__files__/${entry.token}`, method: "POST", headers: {} }, res);
    expect(res.statusCode).toBe(405);
    expect(res.headers).toMatchObject({ Allow: "GET" });
  });
});

describe("the serve_file tool surface", () => {
  it("is named serve_file and steers callers away from persistent content", () => {
    const tool = createServeFileTool();
    expect(tool.name).toBe("serve_file");
    // The description is the only place a model is told not to use this for
    // documents the user keeps, so the steer is part of the contract.
    expect(tool.description).toContain("workspace_write_file");
  });
});
