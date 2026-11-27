import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TaggedLogger } from "../logging/tagged-log.js";
import { integrityOf } from "./control-ui-asset-integrity.js";
import {
  attachUiAssetOrigin,
  checkUiAssetOrigin,
  createUiAssetOriginMonitor,
  UI_ASSET_ORIGIN_CHECK_MAX_BYTES,
  UI_ASSET_ORIGIN_CHECK_REQUEST_ORIGIN,
  UI_ASSET_ORIGIN_EVENTS,
} from "./control-ui-asset-origin-check.js";
import { UI_ASSET_ORIGIN_ENV } from "./control-ui-asset-origin.js";
import type { ControlUiRootState } from "./control-ui.js";

const ORIGIN = "https://assets.example.com";
const ENTRY = "/assets/index-AbCd1234.js";

/** This build's entry script, as this gateway's own copy holds it, and the digest the page carries for it. */
const ENTRY_BODY = "export const build = 1;\n";
const ENTRY_INTEGRITY = integrityOf(Buffer.from(ENTRY_BODY));
const ENTRY_READ = () => ({ path: ENTRY, integrity: ENTRY_INTEGRITY });

function answer(status: number, headers: Record<string, string> = {}, body: string | null = ENTRY_BODY): Response {
  return new Response(status === 200 ? body : null, { status, headers });
}

const GOOD_HEADERS = { "content-type": "text/javascript; charset=utf-8", "access-control-allow-origin": "*" };

function fakeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), infoDedup: vi.fn() } as unknown as TaggedLogger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };
}

describe("checkUiAssetOrigin", () => {
  it("asks with one GET for the entry, an Origin, and no redirect followed", async () => {
    const fetchImpl = vi.fn(async () => answer(200, GOOD_HEADERS));
    await expect(
      checkUiAssetOrigin({ origin: ORIGIN, entryPath: ENTRY, expectedIntegrity: ENTRY_INTEGRITY, fetchImpl }),
    ).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${ORIGIN}${ENTRY}`);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({ Origin: UI_ASSET_ORIGIN_CHECK_REQUEST_ORIGIN });
  });

  it("passes a CDN that echoes the request's Origin", async () => {
    const fetchImpl = async () =>
      answer(200, {
        "content-type": "application/javascript",
        "access-control-allow-origin": UI_ASSET_ORIGIN_CHECK_REQUEST_ORIGIN,
      });
    await expect(
      checkUiAssetOrigin({ origin: ORIGIN, entryPath: ENTRY, expectedIntegrity: ENTRY_INTEGRITY, fetchImpl }),
    ).resolves.toEqual({ ok: true });
  });

  it.each([
    ["the file is missing (another build)", answer(404, GOOD_HEADERS), "answered 404"],
    ["a redirect", answer(302, { ...GOOD_HEADERS, location: "https://elsewhere.example.com/" }), "answered 302"],
    [
      "not JavaScript",
      answer(200, { "content-type": "text/html", "access-control-allow-origin": "*" }),
      "not JavaScript",
    ],
    ["no CORS", answer(200, { "content-type": "text/javascript" }), "Access-Control-Allow-Origin"],
    [
      "CORS for one other origin",
      answer(200, { "content-type": "text/javascript", "access-control-allow-origin": "https://tenant.example.com" }),
      "Access-Control-Allow-Origin",
    ],
    // Everything a HEAD could see is right, and the file is another: swapped, or another build's at this name.
    [
      "the bytes are not this build's",
      answer(200, GOOD_HEADERS, "alert(document.cookie);\n"),
      "differs from this build's",
    ],
    [
      "it says it is larger than any entry script",
      answer(200, { ...GOOD_HEADERS, "content-length": String(UI_ASSET_ORIGIN_CHECK_MAX_BYTES + 1) }),
      "more than any entry script",
    ],
  ])("fails when %s", async (_label, response, reason) => {
    const result = await checkUiAssetOrigin({
      origin: ORIGIN,
      entryPath: ENTRY,
      expectedIntegrity: ENTRY_INTEGRITY,
      fetchImpl: async () => response,
    });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toContain(reason);
  });

  it("stops reading past the cap and fails, when the origin sends an oversized body with no length", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    // An endless body: the check must stop reading on its own, not wait for the end.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    const result = await checkUiAssetOrigin({
      origin: ORIGIN,
      entryPath: ENTRY,
      expectedIntegrity: ENTRY_INTEGRITY,
      fetchImpl: async () => new Response(body, { status: 200, headers: GOOD_HEADERS }),
    });
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? "" : result.reason).toContain("more than any entry script");
    expect(pulled * chunk.byteLength).toBeLessThanOrEqual(UI_ASSET_ORIGIN_CHECK_MAX_BYTES + 4 * chunk.byteLength);
  });

  it("fails, never throws, when the origin does not answer", async () => {
    const fetchImpl = async () => {
      throw new TypeError("fetch failed");
    };
    const result = await checkUiAssetOrigin({
      origin: ORIGIN,
      entryPath: ENTRY,
      expectedIntegrity: ENTRY_INTEGRITY,
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? "" : result.reason).toContain("fetch failed");
  });
});

describe("createUiAssetOriginMonitor", () => {
  it("serves the gateway's own files until a check has passed, and only for the entry it checked", async () => {
    const log = fakeLog();
    const monitor = createUiAssetOriginMonitor({
      origin: ORIGIN,
      readEntry: ENTRY_READ,
      fetchImpl: async () => answer(200, GOOD_HEADERS),
      log,
    });
    expect(monitor.originFor(ENTRY)).toBeNull();
    await monitor.checkNow();
    expect(monitor.originFor(ENTRY)).toBe(ORIGIN);
    expect(monitor.originFor("/assets/index-Other999.js")).toBeNull();
    expect(monitor.originFor(null)).toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: UI_ASSET_ORIGIN_EVENTS.active }),
      expect.any(String),
    );
  });

  it("falls back when a later check fails, and says so once per change", async () => {
    const log = fakeLog();
    let status = 200;
    const monitor = createUiAssetOriginMonitor({
      origin: ORIGIN,
      readEntry: ENTRY_READ,
      fetchImpl: async () => answer(status, GOOD_HEADERS),
      log,
    });
    await monitor.checkNow();
    status = 503;
    await monitor.checkNow();
    await monitor.checkNow();
    expect(monitor.originFor(ENTRY)).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ evt: UI_ASSET_ORIGIN_EVENTS.fallback });
    expect(String(log.warn.mock.calls[0]?.[1])).toContain("answered 503");
    status = 200;
    await monitor.checkNow();
    expect(monitor.originFor(ENTRY)).toBe(ORIGIN);
    expect(log.info).toHaveBeenCalledTimes(2);
  });

  it("falls back when index.html has no entry or cannot be read", async () => {
    const log = fakeLog();
    const fetchImpl = vi.fn(async () => answer(200, GOOD_HEADERS));
    const monitor = createUiAssetOriginMonitor({ origin: ORIGIN, readEntry: () => null, fetchImpl, log });
    await monitor.checkNow();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(String(log.warn.mock.calls[0]?.[1])).toContain("no module entry");

    const unreadable = createUiAssetOriginMonitor({
      origin: ORIGIN,
      readEntry: () => {
        throw new Error("ENOENT");
      },
      fetchImpl,
      log,
    });
    await unreadable.checkNow();
    expect(unreadable.originFor(ENTRY)).toBeNull();
  });

  it("checks at once, then every interval, and stops when the gateway closes", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => answer(200, GOOD_HEADERS));
      const monitor = createUiAssetOriginMonitor({
        origin: ORIGIN,
        readEntry: ENTRY_READ,
        fetchImpl,
        log: fakeLog(),
        intervalMs: 1_000,
      });
      const controller = new AbortController();
      const running = monitor.run(controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      controller.abort();
      await expect(running).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("attachUiAssetOrigin", () => {
  const resolved: ControlUiRootState = { kind: "resolved", path: "/nowhere" };

  it("returns the root untouched and starts nothing when unset", () => {
    const bootJobs = { start: vi.fn() };
    expect(attachUiAssetOrigin({ root: resolved, env: {}, configValue: undefined, bootJobs, log: fakeLog() })).toBe(
      resolved,
    );
    expect(bootJobs.start).not.toHaveBeenCalled();
  });

  it("ignores an invalid value with one warning naming where it came from", () => {
    const bootJobs = { start: vi.fn() };
    const log = fakeLog();
    const root = attachUiAssetOrigin({
      root: resolved,
      env: { [UI_ASSET_ORIGIN_ENV]: "http://assets.example.com" },
      configValue: undefined,
      bootJobs,
      log,
    });
    expect(root).toBe(resolved);
    expect(bootJobs.start).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ evt: UI_ASSET_ORIGIN_EVENTS.invalid, source: "env" });
    expect(String(log.warn.mock.calls[0]?.[1])).toContain(UI_ASSET_ORIGIN_ENV);
  });

  it("ignores a value the state dir's .env supplied, with one warning, and falls back to the config", () => {
    const fromDotEnv = (name: string) => name === UI_ASSET_ORIGIN_ENV;
    const env = { [UI_ASSET_ORIGIN_ENV]: "https://agent-picked.example.com" };

    const unset = { start: vi.fn() };
    const log = fakeLog();
    expect(
      attachUiAssetOrigin({
        root: resolved,
        env,
        configValue: undefined,
        bootJobs: unset,
        log,
        setByStateDirDotEnv: fromDotEnv,
      }),
    ).toBe(resolved);
    expect(unset.start).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ evt: UI_ASSET_ORIGIN_EVENTS.fromDotEnv });

    const configured = { start: vi.fn() };
    const root = attachUiAssetOrigin({
      root: resolved,
      env,
      configValue: ORIGIN,
      bootJobs: configured,
      log: fakeLog(),
      setByStateDirDotEnv: fromDotEnv,
    });
    expect(configured.start).toHaveBeenCalledTimes(1);
    expect(root?.kind === "resolved" && root.assetOrigin).toBeTruthy();
  });

  it("leaves a missing root alone", () => {
    const bootJobs = { start: vi.fn() };
    const missing: ControlUiRootState = { kind: "missing" };
    expect(attachUiAssetOrigin({ root: missing, env: {}, configValue: ORIGIN, bootJobs, log: fakeLog() })).toBe(
      missing,
    );
    expect(bootJobs.start).not.toHaveBeenCalled();
  });

  it("starts the check as a boot job reading the root's own index.html", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-origin-"));
    try {
      await fs.writeFile(path.join(tmp, "index.html"), `<script type="module" src="${ENTRY}"></script>`);
      await fs.mkdir(path.join(tmp, "assets"));
      await fs.writeFile(path.join(tmp, ENTRY), ENTRY_BODY);
      const jobs: Array<(signal: AbortSignal) => Promise<unknown>> = [];
      const fetchImpl = vi.fn(async () => answer(200, GOOD_HEADERS));
      const root = attachUiAssetOrigin({
        root: { kind: "resolved", path: tmp },
        env: {},
        configValue: ORIGIN,
        bootJobs: { start: (_name, job) => jobs.push(job) },
        log: fakeLog(),
        fetchImpl,
      });
      expect(root?.kind === "resolved" && root.assetOrigin).toBeTruthy();
      expect(jobs).toHaveLength(1);
      const controller = new AbortController();
      const running = jobs[0]?.(controller.signal);
      await vi.waitFor(() =>
        expect(root?.kind === "resolved" ? root.assetOrigin?.originFor(ENTRY) : null).toBe(ORIGIN),
      );
      expect(fetchImpl).toHaveBeenCalledWith(`${ORIGIN}${ENTRY}`, expect.anything());
      controller.abort();
      await running;
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
