import fs from "node:fs/promises";
import type { Server } from "node:http";
import express, { type Express } from "express";
import { danger } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { SafeOpenError, readFileWithinRoot } from "../infra/fs-safe.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { readGatewayMediaRetention } from "./gateway-retention.js";
import { detectMime } from "./mime.js";
import { cleanOldMedia, getMediaDir, MEDIA_MAX_BYTES } from "./store.js";

const DEFAULT_TTL_MS = 2 * 60 * 1000;
const MAX_MEDIA_ID_CHARS = 200;
const MEDIA_ID_PATTERN = /^[\p{L}\p{N}._-]+$/u;
const MAX_MEDIA_BYTES = MEDIA_MAX_BYTES;

const log = createSubsystemLogger("media/server");

const isValidMediaId = (id: string) => {
  if (!id) {
    return false;
  }
  if (id.length > MAX_MEDIA_ID_CHARS) {
    return false;
  }
  if (id === "." || id === "..") {
    return false;
  }
  return MEDIA_ID_PATTERN.test(id);
};

/** What `attachMediaRoutes` hands back: the media host's hold on its cleanup timer. */
export type MediaRoutes = {
  /** Clears the host's cleanup timer. Idempotent. `startMediaServer` calls it when its server closes. */
  stopCleanup: () => void;
};

/** One media host: an app with the media route on it, and the one cleanup timer that host owns. */
type MediaHost = {
  ttlMs: number;
  cleanupTimer: ReturnType<typeof setInterval> | null;
  /** True once this host has said it is leaving the directory to the gateway, so it says so once. */
  deferredToGateway: boolean;
};

// By app, so a second attach on the same app adds neither a second route nor a
// second timer. Each attach used to start another interval that nothing kept or
// cleared.
const hostsByApp = new WeakMap<Express, MediaHost>();

/**
 * Serves `GET /media/:id` from the media directory on `app`, and arms the host's
 * cleanup timer, which deletes media files older than `ttlMs` at the top of the
 * directory and in its first level of subdirectories. The route answers 410 for
 * a file older than `ttlMs`, and deletes it. A zero, negative or non-finite
 * `ttlMs` falls back to the two-minute default for both.
 *
 * Idempotent per app: a later attach on the same app keeps the first one's TTL,
 * adds nothing, and only re-arms the timer when `stopCleanup` had cleared it.
 *
 * In a process where the gateway owns media retention (`gateway-retention.ts`)
 * the timer is not armed, and a timer armed before the gateway started stops at
 * its next tick: the gateway's `media-cleanup` job sweeps the directory with the
 * configured `media.ttlHours`, or keeps everything when none is set. The route's
 * expiry and its delete once served are unchanged there; `gateway-retention.ts`
 * says why.
 */
export function attachMediaRoutes(
  app: Express,
  ttlMs = DEFAULT_TTL_MS,
  _runtime: RuntimeEnv = defaultRuntime,
): MediaRoutes {
  let host = hostsByApp.get(app);
  if (!host) {
    // A zero, negative or non-finite TTL is a mistake, not an instruction to
    // delete everything at once (router-coding: code that deletes fails
    // closed), so the host falls back to the default. The route's expiry check
    // reads the same TTL, so it never answers 410 and deletes a file the
    // moment it exists, and the timer never fires on every turn of the loop.
    host = {
      ttlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS,
      cleanupTimer: null,
      deferredToGateway: false,
    };
    hostsByApp.set(app, host);
    registerMediaRoute(app, host.ttlMs);
  }
  armCleanup(host);
  const attached = host;
  return { stopCleanup: () => stopCleanup(attached) };
}

function armCleanup(host: MediaHost): void {
  if (host.cleanupTimer || standDownForGateway(host)) {
    return;
  }
  host.cleanupTimer = startPeriodicTask({
    name: "media-host-cleanup",
    intervalMs: host.ttlMs,
    unref: true,
    run: () => (standDownForGateway(host) ? undefined : cleanOldMedia(host.ttlMs, { recursive: false })),
    onError: (err) =>
      log.warn(
        `evt=media_host_cleanup_failed dir=${getMediaDir()} ttl_ms=${host.ttlMs} error=${formatErrorMessage(err)}`,
      ),
  });
}

function stopCleanup(host: MediaHost): void {
  if (host.cleanupTimer) {
    clearInterval(host.cleanupTimer);
    host.cleanupTimer = null;
  }
}

/** True when the gateway owns media retention in this process, after stopping this host's timer. */
function standDownForGateway(host: MediaHost): boolean {
  const gateway = readGatewayMediaRetention();
  if (!gateway) {
    return false;
  }
  stopCleanup(host);
  if (!host.deferredToGateway) {
    host.deferredToGateway = true;
    log.info(
      `evt=media_host_cleanup_deferred owner=gateway dir=${getMediaDir()} host_ttl_ms=${host.ttlMs} gateway_ttl_ms=${gateway.ttlMs ?? "none"}`,
    );
  }
  return true;
}

function registerMediaRoute(app: Express, ttlMs: number): void {
  const mediaDir = getMediaDir();

  app.get("/media/:id", async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    const id = req.params.id;
    if (!isValidMediaId(id)) {
      res.status(400).send("invalid path");
      return;
    }
    try {
      const {
        buffer: data,
        realPath,
        stat,
      } = await readFileWithinRoot({
        rootDir: mediaDir,
        relativePath: id,
        maxBytes: MAX_MEDIA_BYTES,
      });
      if (Date.now() - stat.mtimeMs > ttlMs) {
        await fs.rm(realPath).catch(() => {});
        res.status(410).send("expired");
        return;
      }
      const mime = await detectMime({ buffer: data, filePath: realPath });
      if (mime) {
        res.type(mime);
      }
      res.send(data);
      // best-effort single-use cleanup after response ends
      res.on("finish", () => {
        const cleanup = () => {
          void fs.rm(realPath).catch(() => {});
        };
        // Tests should not pay for time-based cleanup delays.
        if (process.env.VITEST || process.env.NODE_ENV === "test") {
          queueMicrotask(cleanup);
          return;
        }
        setTimeout(cleanup, 50);
      });
    } catch (err) {
      if (err instanceof SafeOpenError) {
        if (err.code === "outside-workspace") {
          res.status(400).send("file is outside workspace root");
          return;
        }
        if (err.code === "invalid-path") {
          res.status(400).send("invalid path");
          return;
        }
        if (err.code === "not-found") {
          res.status(404).send("not found");
          return;
        }
        if (err.code === "too-large") {
          res.status(413).send("too large");
          return;
        }
      }
      res.status(404).send("not found");
    }
  });
}

export async function startMediaServer(
  port: number,
  ttlMs = DEFAULT_TTL_MS,
  runtime: RuntimeEnv = defaultRuntime,
): Promise<Server> {
  const app = express();
  const media = attachMediaRoutes(app, ttlMs, runtime);
  return await new Promise((resolve, reject) => {
    let listening = false;
    const server = app.listen(port, "127.0.0.1");
    // The cleanup timer is this host's: it ends when the server closes, or when
    // the server never got as far as listening.
    server.once("close", media.stopCleanup);
    server.once("listening", () => {
      listening = true;
      resolve(server);
    });
    server.once("error", (err) => {
      if (!listening) {
        media.stopCleanup();
      }
      runtime.error(danger(`Media server failed: ${String(err)}`));
      reject(err);
    });
  });
}
