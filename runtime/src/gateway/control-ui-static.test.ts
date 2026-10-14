import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  acceptedEncodings,
  cacheControlFor,
  entityTagFor,
  IMMUTABLE_CACHE_CONTROL,
  isContentHashedAsset,
  isNotModified,
  isPrecompressedExtension,
  REVALIDATE_CACHE_CONTROL,
} from "./control-ui-static.js";

const request = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

describe("isContentHashedAsset", () => {
  it("recognises the names the UI build emits, including hashes that hold - or _", () => {
    // Real names from a production build (2026-09-25).
    for (const name of [
      "assets/index-CVAe4lBE.js",
      "assets/index-bbtdzbdu.css",
      "assets/plyr-icons-Bk-OlDKi.svg",
      "assets/use-reduced-motion-MMJEUoDS.js",
      "assets/xlsx-B6sNpj_1.js",
    ]) {
      expect(isContentHashedAsset(name), name).toBe(true);
      expect(cacheControlFor(name)).toBe(IMMUTABLE_CACHE_CONTROL);
    }
  });

  it("revalidates anything that is not a hashed name directly under assets/", () => {
    for (const name of [
      "index.html",
      "sw.js",
      "manifest.webmanifest",
      "icon-512.png",
      "assets/app.js",
      "assets/index-CVAe4lB.js",
      "index-CVAe4lBE.js",
      "assets/nested/index-CVAe4lBE.js",
      "og-image-player-one.png",
    ]) {
      expect(isContentHashedAsset(name), name).toBe(false);
      expect(cacheControlFor(name)).toBe(REVALIDATE_CACHE_CONTROL);
    }
  });
});

describe("acceptedEncodings", () => {
  it("prefers brotli, then gzip, whatever order the client lists them in", () => {
    expect(acceptedEncodings("gzip, deflate, br, zstd")).toEqual(["br", "gzip"]);
    expect(acceptedEncodings("gzip;q=1.0, br;q=0.5")).toEqual(["br", "gzip"]);
  });

  it("drops an encoding refused with q=0", () => {
    expect(acceptedEncodings("br;q=0, gzip")).toEqual(["gzip"]);
    expect(acceptedEncodings("gzip;q=0.000, br")).toEqual(["br"]);
  });

  it("reads * as every encoding not listed", () => {
    expect(acceptedEncodings("*")).toEqual(["br", "gzip"]);
    expect(acceptedEncodings("*, br;q=0")).toEqual(["gzip"]);
    expect(acceptedEncodings("*;q=0")).toEqual([]);
  });

  it("offers nothing pre-compressed without a header, or for identity alone", () => {
    expect(acceptedEncodings(undefined)).toEqual([]);
    expect(acceptedEncodings("")).toEqual([]);
    expect(acceptedEncodings("identity")).toEqual([]);
  });

  it("joins a repeated header", () => {
    expect(acceptedEncodings(["gzip", "br"])).toEqual(["br", "gzip"]);
  });
});

describe("isPrecompressedExtension", () => {
  it("covers the text types the build compresses and not the images", () => {
    for (const ext of [".js", ".css", ".html", ".svg", ".json", ".map", ".JS"]) {
      expect(isPrecompressedExtension(ext), ext).toBe(true);
    }
    for (const ext of [".png", ".jpg", ".ico", ".webp", ".mp3", ".webmanifest"]) {
      expect(isPrecompressedExtension(ext), ext).toBe(false);
    }
  });
});

describe("isNotModified", () => {
  const mtimeMs = Date.UTC(2026, 8, 25, 6, 0, 0, 750);
  const etag = entityTagFor({ mtimeMs, size: 1234 });

  it("gives each encoding of one file its own tag", () => {
    expect(etag).toBe(`"${Math.floor(mtimeMs).toString(16)}-4d2"`);
    expect(entityTagFor({ mtimeMs, size: 1234 }, "br")).not.toBe(etag);
    expect(entityTagFor({ mtimeMs, size: 1234 }, "br")).not.toBe(entityTagFor({ mtimeMs, size: 1234 }, "gzip"));
  });

  it("matches If-None-Match weakly, in a list, and for *", () => {
    expect(isNotModified(request({ "if-none-match": etag }), { etag, mtimeMs })).toBe(true);
    expect(isNotModified(request({ "if-none-match": `W/${etag}` }), { etag, mtimeMs })).toBe(true);
    expect(isNotModified(request({ "if-none-match": `"other", ${etag}` }), { etag, mtimeMs })).toBe(true);
    expect(isNotModified(request({ "if-none-match": "*" }), { etag, mtimeMs })).toBe(true);
    expect(isNotModified(request({ "if-none-match": '"other"' }), { etag, mtimeMs })).toBe(false);
  });

  it("ignores If-Modified-Since when If-None-Match is present", () => {
    const later = new Date(mtimeMs + 60_000).toUTCString();
    expect(isNotModified(request({ "if-none-match": '"other"', "if-modified-since": later }), { etag, mtimeMs })).toBe(
      false,
    );
  });

  it("compares If-Modified-Since to the second", () => {
    const sameSecond = new Date(mtimeMs).toUTCString();
    expect(isNotModified(request({ "if-modified-since": sameSecond }), { etag, mtimeMs })).toBe(true);
    const earlier = new Date(mtimeMs - 1000).toUTCString();
    expect(isNotModified(request({ "if-modified-since": earlier }), { etag, mtimeMs })).toBe(false);
    expect(isNotModified(request({ "if-modified-since": "not a date" }), { etag, mtimeMs })).toBe(false);
  });

  it("is false for an unconditional request, including one with no headers object", () => {
    expect(isNotModified(request({}), { etag, mtimeMs })).toBe(false);
    expect(isNotModified({} as IncomingMessage, { etag, mtimeMs })).toBe(false);
  });
});
