// Serves a built `ui/dist` the way the runtime serves the Control UI, for the
// CSP and 320 px gates, when no runtime can run in the lane:
//
//   node --experimental-strip-types ui/src/components/ui-cards/host/gates/serve-dist.mjs [port] [ui/dist]
//
// The headers are the runtime's own: `Content-Security-Policy` from
// `buildControlUiCspHeader` (with the inline-script hashes of index.html, as
// control-ui.ts computes them), `X-Frame-Options: DENY`,
// `X-Content-Type-Options: nosniff`, no-cache for HTML and a `.br` or `.gz`
// sibling for assets when the client accepts it. Two extra routes exist for
// the gates only:
//
//   /cards-gate.html     index.html plus a `#gate` mount and a boot module, so
//                        the sample card renders on the real surface without a
//                        gateway behind the app's connection gates. Everything
//                        that is not the gate is hidden by one style rule.
//   /cards-gate-boot.js  imports the built cards chunk and mounts the sample.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { buildControlUiCspHeader, computeInlineScriptHashes } from "../../../../../../runtime/src/gateway/control-ui-csp.ts";

const port = Number(process.argv[2] ?? 4318);
const dist = path.resolve(process.argv[3] ?? "ui/dist");
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
};

const cardsChunk = fs.readdirSync(path.join(dist, "assets")).find((f) => /^cards-chunk-[^.]+\.js$/.test(f));
if (!cardsChunk) throw new Error("no cards-chunk-*.js in dist/assets; build first");

function baseHeaders(res) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendHtml(res, body) {
  baseHeaders(res);
  res.setHeader("Content-Security-Policy", buildControlUiCspHeader({ inlineScriptHashes: computeInlineScriptHashes(body) }));
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Content-Type", types[".html"]);
  res.end(body);
}

function sendAsset(req, res, file) {
  baseHeaders(res);
  res.setHeader("Content-Security-Policy", buildControlUiCspHeader());
  res.setHeader("Content-Type", types[path.extname(file)] ?? "application/octet-stream");
  res.setHeader("Cache-Control", file.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  const accepts = String(req.headers["accept-encoding"] ?? "");
  for (const [ext, encoding] of [[".br", "br"], [".gz", "gzip"]]) {
    if (accepts.includes(encoding) && fs.existsSync(file + ext)) {
      res.setHeader("Content-Encoding", encoding);
      res.setHeader("Vary", "Accept-Encoding");
      fs.createReadStream(file + ext).pipe(res);
      return;
    }
  }
  fs.createReadStream(file).pipe(res);
}

const indexHtml = () => fs.readFileSync(path.join(dist, "index.html"), "utf8");

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  if (url.pathname === "/cards-gate-boot.js") {
    baseHeaders(res);
    res.setHeader("Content-Security-Policy", buildControlUiCspHeader());
    res.setHeader("Content-Type", types[".js"]);
    res.setHeader("Cache-Control", "no-cache");
    res.end(`import("/assets/${cardsChunk}").then((m) => m.mountGateSurface(document.getElementById("gate")));\n`);
    return;
  }
  if (url.pathname === "/cards-gate.html") {
    const extra =
      '<style>body > :not(#gate) { display: none !important; }</style>' +
      '<div id="gate"></div><script type="module" src="/cards-gate-boot.js"></script>';
    sendHtml(res, indexHtml().replace("</body>", `${extra}</body>`));
    return;
  }
  const rel = url.pathname.replace(/^\/+/, "");
  const file = path.join(dist, rel);
  if (rel && !rel.endsWith("/") && file.startsWith(dist) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    if (path.basename(file) === "index.html") sendHtml(res, fs.readFileSync(file, "utf8"));
    else sendAsset(req, res, file);
    return;
  }
  if (/\.[a-z0-9]+$/i.test(rel)) {
    baseHeaders(res);
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  sendHtml(res, indexHtml());
});

server.listen(port, "127.0.0.1", () => {
  console.log(JSON.stringify({ listening: `http://127.0.0.1:${port}`, dist, cardsChunk, csp: buildControlUiCspHeader() }));
});
