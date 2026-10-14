/**
 * PowerPoint preview for the Workspace file route: converts a .pptx/.ppt to a
 * PDF with headless LibreOffice, fingerprinted by source path, size and mtime
 * into a private cache under the managed temp root. Moved verbatim from the
 * plugin by plugin-migration chunk 23; the HTTP handler reaches it through the
 * `player-one-workspaces` seam until it moves too.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolveManagedPlayerOneTmpDir } from "../infra/managed-temp.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export type PptxPreviewRunner = (executable: string, args: string[], options: { timeoutMs: number }) => Promise<void>;

export interface PptxPreviewServiceOptions {
  cacheRoot?: string;
  cacheMaxAgeMs?: number;
  maxSourceBytes?: number;
  timeoutMs?: number;
  sofficePath?: string;
  runner?: PptxPreviewRunner;
}

export interface PptxPreviewService {
  renderPdf(inputPath: string): Promise<string>;
}

export function isPowerPointPath(filePath: string): boolean {
  const extension = extname(filePath).toLowerCase();
  return extension === ".pptx" || extension === ".ppt";
}

async function defaultRunner(executable: string, args: string[], options: { timeoutMs: number }): Promise<void> {
  await execFileAsync(executable, args, {
    timeout: options.timeoutMs,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
}

function sourceCacheKey(inputPath: string, size: number, modifiedMs: number): string {
  return createHash("sha256")
    .update(resolve(inputPath))
    .update("\0")
    .update(String(size))
    .update("\0")
    .update(String(Math.trunc(modifiedMs)))
    .digest("hex");
}

async function existingNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const fileStat = await stat(filePath);
    return fileStat.isFile() && fileStat.size > 0;
  } catch {
    return false;
  }
}

export function createPptxPreviewService(options: PptxPreviewServiceOptions = {}): PptxPreviewService {
  const cacheRoot = resolve(options.cacheRoot ?? join(resolveManagedPlayerOneTmpDir(), "pptx-preview"));
  const cacheMaxAgeMs = options.cacheMaxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS;
  const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sofficePath = options.sofficePath?.trim() || process.env.PLAYER_ONE_SOFFICE_PATH?.trim() || "soffice";
  const runner = options.runner ?? defaultRunner;
  const inFlight = new Map<string, Promise<string>>();
  let lastCleanupAt = 0;

  async function cleanupStaleCache(now: number): Promise<void> {
    if (now - lastCleanupAt < Math.min(cacheMaxAgeMs, 60 * 60 * 1000)) {
      return;
    }
    lastCleanupAt = now;
    let entries: string[];
    try {
      entries = await readdir(cacheRoot);
    } catch {
      return;
    }
    await Promise.all(
      entries
        .filter((entry) => entry.endsWith(".pdf"))
        .map(async (entry) => {
          const filePath = join(cacheRoot, entry);
          try {
            const fileStat = await stat(filePath);
            if (now - fileStat.mtimeMs > cacheMaxAgeMs) {
              await rm(filePath, { force: true });
            }
          } catch {
            // Another request or the operating system may have removed it.
          }
        }),
    );
  }

  async function convert(inputPath: string, cachePath: string): Promise<string> {
    const workDir = await mkdtemp(join(cacheRoot, ".work-"));
    try {
      const profileDir = join(workDir, "lo-profile");
      await mkdir(profileDir, { recursive: true });
      await runner(
        sofficePath,
        [
          "--headless",
          "--nologo",
          "--nodefault",
          "--nolockcheck",
          "--nofirststartwizard",
          `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
          "--convert-to",
          "pdf",
          "--outdir",
          workDir,
          inputPath,
        ],
        { timeoutMs },
      );

      const expectedPdf = join(workDir, `${basename(inputPath, extname(inputPath))}.pdf`);
      if (!(await existingNonEmptyFile(expectedPdf))) {
        throw new Error("LibreOffice did not produce a PDF preview");
      }
      await rename(expectedPdf, cachePath);
      await chmod(cachePath, 0o600);
      return cachePath;
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    async renderPdf(inputPath: string): Promise<string> {
      if (!isPowerPointPath(inputPath)) {
        throw new Error("PowerPoint preview only accepts .pptx or .ppt files");
      }

      const sourceStat = await stat(inputPath);
      if (!sourceStat.isFile()) {
        throw new Error("PowerPoint preview source is not a file");
      }
      if (sourceStat.size > maxSourceBytes) {
        throw new Error(`PowerPoint preview source exceeds ${maxSourceBytes} bytes`);
      }

      await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
      await chmod(cacheRoot, 0o700);
      void cleanupStaleCache(Date.now());

      const key = sourceCacheKey(inputPath, sourceStat.size, sourceStat.mtimeMs);
      const cachePath = join(cacheRoot, `${key}.pdf`);
      if (await existingNonEmptyFile(cachePath)) {
        return cachePath;
      }

      const current = inFlight.get(key);
      if (current) {
        return current;
      }

      const pending = convert(resolve(inputPath), cachePath).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, pending);
      return pending;
    },
  };
}

/**
 * The default service is one per process, not one per module graph: its
 * in-flight map is what makes two concurrent requests for the same deck one
 * conversion, and its cleanup clock is what keeps the sweep to once an hour.
 * The plugin loader evaluates this module a second time, so a module-scoped
 * instance would be two of each. Proven by
 * `pptx-preview.plugin-graph-singleton.test.ts`.
 */
const DEFAULT_PPTX_PREVIEW_SERVICE_KEY: unique symbol = Symbol.for(
  "player-one.workspaces.pptx-preview",
) as unknown as typeof DEFAULT_PPTX_PREVIEW_SERVICE_KEY;

const defaultPptxPreviewService = resolveGlobalSingleton<PptxPreviewService>(DEFAULT_PPTX_PREVIEW_SERVICE_KEY, () =>
  createPptxPreviewService(),
);

export function renderPowerPointPreviewPdf(inputPath: string): Promise<string> {
  return defaultPptxPreviewService.renderPdf(inputPath);
}
