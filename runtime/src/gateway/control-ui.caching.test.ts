import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildWasmWorkerCspHeader } from "./control-ui-csp.js";
import { IMMUTABLE_CACHE_CONTROL, REVALIDATE_CACHE_CONTROL } from "./control-ui-static.js";
import { handleControlUiHttpRequest } from "./control-ui.js";
import { makeMockHttpResponse } from "./test-http-response.js";

// #845: the gateway serves the dashboard bundle itself on bare-metal hosts. It
// used to send every file `no-cache` with no validator and no compression, so
// every load downloaded about 4 MB in full. These pin the caching and encoding
// each kind of file now gets.

const HASHED_JS = "index-CVAe4lBE.js";
const JS_BODY = "console.log('the raw bundle');\n".repeat(20);
const JS_BR = "brotli-bytes";
const JS_GZ = "gzip-bytes-longer";
const MTIME = new Date(Date.UTC(2026, 8, 25, 6, 0, 0));

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-cache-"));
  await fs.mkdir(path.join(root, "assets"), { recursive: true });
  await write("index.html", "<html><script>boot()</script></html>\n");
  await write("sw.js", "self.addEventListener('fetch', () => {});\n");
  await write("icon-512.png", "png-bytes");
  await write(`assets/${HASHED_JS}`, JS_BODY);
  await write(`assets/${HASHED_JS}.br`, JS_BR);
  await write(`assets/${HASHED_JS}.gz`, JS_GZ);
  await write("assets/plyr-icons-Bk-OlDKi.svg", "<svg/>");
  await write("assets/only-gzip-Ab_cD3fG.css", "body{}");
  await write("assets/only-gzip-Ab_cD3fG.css.gz", "css-gz");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(rel: string, body: string) {
  const file = path.join(root, rel);
  await fs.writeFile(file, body);
  await fs.utimes(file, MTIME, MTIME);
}

function request(url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") {
  const { res, setHeader, end } = makeMockHttpResponse();
  const handled = handleControlUiHttpRequest({ url, method, headers } as unknown as IncomingMessage, res, {
    root: { kind: "resolved", path: root },
  });
  const header = (name: string) => {
    const calls = setHeader.mock.calls.filter((call) => String(call[0]).toLowerCase() === name.toLowerCase());
    return calls.length > 0 ? String(calls[calls.length - 1]?.[1]) : undefined;
  };
  const body = () => {
    const chunk = end.mock.calls[0]?.[0];
    return chunk === undefined ? undefined : String(chunk);
  };
  return { handled, status: () => res.statusCode, header, body, endArgs: () => end.mock.calls[0]?.length ?? -1 };
}

describe("control UI caching", () => {
  it("caches a content-hashed asset for a year, with validators and its real length", () => {
    const r = request(`/assets/${HASHED_JS}`);
    expect(r.handled).toBe(true);
    expect(r.status()).toBe(200);
    expect(r.header("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(r.header("Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(r.header("ETag")).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(r.header("Last-Modified")).toBe(MTIME.toUTCString());
    expect(r.header("Content-Length")).toBe(String(Buffer.byteLength(JS_BODY)));
    expect(r.body()).toBe(JS_BODY);
  });

  it("treats a hash holding - or _ as a hash", () => {
    expect(request("/assets/plyr-icons-Bk-OlDKi.svg").header("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
  });

  it("revalidates a file under assets/ whose name carries no hash", async () => {
    await write("assets/app.js", "plain");
    const r = request("/assets/app.js");
    expect(r.header("Cache-Control")).toBe(REVALIDATE_CACHE_CONTROL);
    expect(r.header("ETag")).toBeDefined();
    expect(r.header("Last-Modified")).toBe(MTIME.toUTCString());
  });

  it("revalidates sw.js and the root's other files, with validators", () => {
    for (const url of ["/sw.js", "/icon-512.png"]) {
      const r = request(url);
      expect(r.header("Cache-Control"), url).toBe(REVALIDATE_CACHE_CONTROL);
      expect(r.header("ETag"), url).toBeDefined();
      expect(r.header("Last-Modified"), url).toBe(MTIME.toUTCString());
    }
  });

  it("revalidates index.html, with validators, on / and on an SPA route alike", () => {
    const direct = request("/");
    const fallback = request("/chat/agent/main");
    for (const r of [direct, fallback]) {
      expect(r.status()).toBe(200);
      expect(r.header("Cache-Control")).toBe(REVALIDATE_CACHE_CONTROL);
      expect(r.header("Last-Modified")).toBe(MTIME.toUTCString());
      expect(r.header("Content-Length")).toBe(String(Buffer.byteLength(r.body() ?? "")));
      expect(r.header("Content-Security-Policy")).toContain("'sha256-");
    }
    expect(fallback.header("ETag")).toBe(direct.header("ETag"));
  });

  it("answers 304 with no body when the client's copy is current", () => {
    for (const url of [`/assets/${HASHED_JS}`, "/sw.js", "/", "/chat/agent/main"]) {
      const etag = request(url).header("ETag") ?? "";
      const r = request(url, { "if-none-match": etag });
      expect(r.status(), url).toBe(304);
      expect(r.endArgs(), url).toBe(0);
      expect(r.header("ETag"), url).toBe(etag);
      expect(r.header("Content-Length"), url).toBeUndefined();
    }
    const byDate = request("/sw.js", { "if-modified-since": MTIME.toUTCString() });
    expect(byDate.status()).toBe(304);
  });

  it("keeps the CSP on a 304 for index.html, so the refreshed headers still allow its scripts", () => {
    const etag = request("/").header("ETag") ?? "";
    expect(request("/", { "if-none-match": etag }).header("Content-Security-Policy")).toContain("'sha256-");
  });

  it("sends the whole file again once it changes", async () => {
    const etag = request("/sw.js").header("ETag") ?? "";
    const file = path.join(root, "sw.js");
    await fs.writeFile(file, "a longer service worker\n");
    await fs.utimes(file, new Date(MTIME.getTime() + 5000), new Date(MTIME.getTime() + 5000));
    const r = request("/sw.js", { "if-none-match": etag });
    expect(r.status()).toBe(200);
    expect(r.body()).toBe("a longer service worker\n");
  });
});

describe("control UI pre-compressed encodings", () => {
  it("sends the brotli sibling when the client accepts it, typed as the original", () => {
    const r = request(`/assets/${HASHED_JS}`, { "accept-encoding": "gzip, deflate, br, zstd" });
    expect(r.header("Content-Encoding")).toBe("br");
    expect(r.header("Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(r.header("Vary")).toBe("Accept-Encoding");
    expect(r.header("Content-Length")).toBe(String(JS_BR.length));
    expect(r.header("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(r.header("ETag")).toMatch(/-br"$/);
    expect(r.body()).toBe(JS_BR);
  });

  it("sends gzip when brotli is refused or absent", () => {
    const refused = request(`/assets/${HASHED_JS}`, { "accept-encoding": "br;q=0, gzip" });
    expect(refused.header("Content-Encoding")).toBe("gzip");
    expect(refused.body()).toBe(JS_GZ);
    const absent = request("/assets/only-gzip-Ab_cD3fG.css", { "accept-encoding": "br, gzip" });
    expect(absent.header("Content-Encoding")).toBe("gzip");
    expect(absent.header("Content-Type")).toBe("text/css; charset=utf-8");
    expect(absent.body()).toBe("css-gz");
  });

  it("serves the 3D viewer's WebAssembly from its versioned folder as application/wasm, compressed when it can", async () => {
    // ui/src/components/workspace/viewers/model/o3dv-libs.ts: a browser compiles WebAssembly as it streams in only
    // when it arrives typed application/wasm.
    const dir = "assets/3d/occt-import-js@0.0.22/dist";
    await fs.mkdir(path.join(root, dir), { recursive: true });
    await write(`${dir}/occt-import-js.wasm`, "wasm-bytes");
    await write(`${dir}/occt-import-js.wasm.br`, "wasm-br");
    const r = request(`/${dir}/occt-import-js.wasm`, { "accept-encoding": "br" });
    expect(r.status()).toBe(200);
    expect(r.header("Content-Type")).toBe("application/wasm");
    expect(r.header("Content-Encoding")).toBe("br");
    expect(r.body()).toBe("wasm-br");
    // Named for its version, not hashed: revalidated here (nginx caches assets/ for a year on k8s).
    expect(r.header("Cache-Control")).toBe(REVALIDATE_CACHE_CONTROL);
  });

  it("sends the 3D viewer's CAD worker its own policy, and every other file the page's", async () => {
    // control-ui-csp.ts, buildWasmWorkerCspHeader: a worker takes its CSP from its own script's response.
    const dir = "assets/3d/occt-import-js@0.0.22/dist";
    await fs.mkdir(path.join(root, dir), { recursive: true });
    await write(`${dir}/occt-import-js-worker.js`, "importScripts('occt-import-js.js');");
    await write(`${dir}/occt-import-js-worker.js.br`, "worker-br");
    await write(`${dir}/occt-import-js.js`, "var occtimportjs;");
    const page = request(`/assets/${HASHED_JS}`).header("Content-Security-Policy");
    expect(page).toContain("script-src 'self'");
    expect(page).not.toContain("'unsafe-eval'");
    const encodings: Record<string, string>[] = [{}, { "accept-encoding": "br" }];
    for (const headers of encodings) {
      const worker = request(`/${dir}/occt-import-js-worker.js`, headers);
      expect(worker.status()).toBe(200);
      expect(worker.header("Content-Security-Policy")).toBe(buildWasmWorkerCspHeader());
    }
    // The parser the worker loads is an ordinary file of the bundle.
    expect(request(`/${dir}/occt-import-js.js`).header("Content-Security-Policy")).toBe(page);
  });

  it("falls back to the file as is when no accepted sibling exists, still varying by encoding", () => {
    const r = request("/assets/plyr-icons-Bk-OlDKi.svg", { "accept-encoding": "br, gzip" });
    expect(r.header("Content-Encoding")).toBeUndefined();
    expect(r.header("Vary")).toBe("Accept-Encoding");
    expect(r.body()).toBe("<svg/>");
  });

  it("sends the file as is to a client that accepts no encoding", () => {
    const r = request(`/assets/${HASHED_JS}`);
    expect(r.header("Content-Encoding")).toBeUndefined();
    expect(r.header("Vary")).toBe("Accept-Encoding");
    expect(r.body()).toBe(JS_BODY);
  });

  it("gives each encoding its own validator, and a 304 only for the one the client holds", () => {
    const brTag = request(`/assets/${HASHED_JS}`, { "accept-encoding": "br" }).header("ETag") ?? "";
    const rawTag = request(`/assets/${HASHED_JS}`).header("ETag") ?? "";
    expect(brTag).not.toBe(rawTag);
    expect(request(`/assets/${HASHED_JS}`, { "accept-encoding": "br", "if-none-match": brTag }).status()).toBe(304);
    expect(request(`/assets/${HASHED_JS}`, { "if-none-match": brTag }).status()).toBe(200);
  });

  it("answers HEAD with the sibling's headers and length and no body", () => {
    const r = request(`/assets/${HASHED_JS}`, { "accept-encoding": "br" }, "HEAD");
    expect(r.status()).toBe(200);
    expect(r.header("Content-Encoding")).toBe("br");
    expect(r.header("Content-Length")).toBe(String(JS_BR.length));
    expect(r.endArgs()).toBe(0);
  });

  it("never compresses index.html, whose CSP hashes are computed from its own bytes", async () => {
    await write("index.html.br", "stale-brotli");
    const r = request("/", { "accept-encoding": "br, gzip" });
    expect(r.header("Content-Encoding")).toBeUndefined();
    expect(r.body()).toContain("<script>boot()</script>");
  });

  it("does not vary a type the build never compresses", () => {
    expect(request("/icon-512.png", { "accept-encoding": "br" }).header("Vary")).toBeUndefined();
  });

  it("refuses a sibling that is a symlink leaving the root, and serves the original", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-cache-outside-"));
    try {
      await fs.writeFile(path.join(outside, "secret"), "outside-secret");
      await write("assets/app-Zz9_Yy8x.js", "inside");
      await fs.symlink(path.join(outside, "secret"), path.join(root, "assets", "app-Zz9_Yy8x.js.br"));
      const r = request("/assets/app-Zz9_Yy8x.js", { "accept-encoding": "br" });
      expect(r.status()).toBe(200);
      expect(r.header("Content-Encoding")).toBeUndefined();
      expect(r.body()).toBe("inside");
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a hardlinked sibling, as it refuses a hardlinked file", async () => {
    await write("assets/app-Hh7_Gg6f.js", "inside");
    await write("assets/elsewhere.bin", "linked-bytes");
    await fs.link(path.join(root, "assets", "elsewhere.bin"), path.join(root, "assets", "app-Hh7_Gg6f.js.gz"));
    const r = request("/assets/app-Hh7_Gg6f.js", { "accept-encoding": "gzip" });
    expect(r.header("Content-Encoding")).toBeUndefined();
    expect(r.body()).toBe("inside");
  });

  it("does not serve an orphan sibling for a file that does not exist", async () => {
    await write("assets/missing-Qq1_Ww2e.js.br", "orphan");
    const r = request("/assets/missing-Qq1_Ww2e.js", { "accept-encoding": "br" });
    expect(r.status()).toBe(404);
  });
});
