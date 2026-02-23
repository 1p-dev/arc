import { createReadStream } from "fs";
import { stat } from "fs/promises";
import { join, extname, resolve } from "path";

const DIST = resolve(__dirname, "../../ui/dist");
const PREFIX = "/__teams__";

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
};

export async function teamsHttpHandler(req: any, res: any): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith(PREFIX)) return false;

  let rel = url.pathname.slice(PREFIX.length) || "/index.html";
  if (rel === "/") rel = "/index.html";
  if (!extname(rel)) rel = "/index.html"; // SPA fallback

  const abs = resolve(DIST, "." + rel);
  if (!abs.startsWith(DIST)) {
    res.writeHead(403);
    res.end("Forbidden");
    return true;
  }

  try {
    await stat(abs);
  } catch {
    // File not found -- serve index.html for SPA routing
    const idx = join(DIST, "index.html");
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    createReadStream(idx).pipe(res);
    return true;
  }

  const mime = MIME[extname(abs)] ?? "application/octet-stream";
  const cache = mime === "text/html" ? "no-store" : "public, max-age=31536000, immutable";
  res.writeHead(200, { "Content-Type": mime, "Cache-Control": cache });
  createReadStream(abs).pipe(res);
  return true;
}
