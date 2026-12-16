import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FileChooser, Page } from "playwright-core";
import { resolvePreferredPlayerOneTmpDir } from "../infra/tmp-player-one-dir.js";
import { writeViaSiblingTempPath } from "./output-atomic.js";
import { DEFAULT_UPLOAD_DIR, resolveStrictExistingPathsWithinRoot } from "./paths.js";
import { ensurePageState, getPageForTargetId, refLocator, restoreRoleRefsForTarget } from "./pw-session.js";
import { friendlyError } from "./pw-tools-core.friendly-error.js";
import {
  bumpDialogArmId,
  bumpDownloadArmId,
  bumpUploadArmId,
  normalizeTimeoutMs,
  requireRef,
} from "./pw-tools-core.shared.js";
import { sanitizeUntrustedFileName } from "./safe-filename.js";

function buildTempDownloadPath(fileName: string): string {
  const id = crypto.randomUUID();
  const safeName = sanitizeUntrustedFileName(fileName, "download.bin");
  return path.join(resolvePreferredPlayerOneTmpDir(), "downloads", `${id}-${safeName}`);
}

function createPageDownloadWaiter(page: Page, timeoutMs: number) {
  let done = false;
  let timer: NodeJS.Timeout | undefined;
  let handler: ((download: unknown) => void) | undefined;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = undefined;
    if (handler) {
      page.off("download", handler as never);
      handler = undefined;
    }
  };

  const promise = new Promise<unknown>((resolve, reject) => {
    handler = (download: unknown) => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      resolve(download);
    };

    page.on("download", handler as never);
    timer = setTimeout(() => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      reject(new Error("Timeout waiting for download"));
    }, timeoutMs);
  });

  return {
    promise,
    cancel: () => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
    },
  };
}

type DownloadPayload = {
  url?: () => string;
  suggestedFilename?: () => string;
  saveAs?: (outPath: string) => Promise<void>;
};

async function saveDownloadPayload(download: DownloadPayload, outPath: string) {
  const suggested = download.suggestedFilename?.() || "download.bin";
  const requestedPath = outPath?.trim();
  const resolvedOutPath = path.resolve(requestedPath || buildTempDownloadPath(suggested));
  await fs.mkdir(path.dirname(resolvedOutPath), { recursive: true });

  if (!requestedPath) {
    await download.saveAs?.(resolvedOutPath);
  } else {
    await writeViaSiblingTempPath({
      rootDir: path.dirname(resolvedOutPath),
      targetPath: resolvedOutPath,
      writeTemp: async (tempPath) => {
        await download.saveAs?.(tempPath);
      },
    });
  }

  return {
    url: download.url?.() || "",
    suggestedFilename: suggested,
    path: resolvedOutPath,
  };
}

async function awaitDownloadPayload(params: {
  waiter: ReturnType<typeof createPageDownloadWaiter>;
  state: ReturnType<typeof ensurePageState>;
  armId: number;
  outPath?: string;
}) {
  try {
    const download = (await params.waiter.promise) as DownloadPayload;
    if (params.state.armIdDownload !== params.armId) {
      throw new Error("Download was superseded by another waiter");
    }
    return await saveDownloadPayload(download, params.outPath ?? "");
  } catch (err) {
    params.waiter.cancel();
    throw err;
  }
}

/**
 * How an armed file chooser ended. Only `set` means the files reached the page.
 * `no_chooser`: nothing opened a chooser before the timeout. `superseded`: a later
 * arm took over. `refused`: the paths failed the use-time check. `failed`:
 * Playwright could not set them.
 */
export type FileUploadOutcome =
  | { status: "set" }
  | { status: "no_chooser" }
  | { status: "superseded" }
  | { status: "refused"; error: string }
  | { status: "failed"; error: string };

export interface FileUploadArm {
  /** Settles once the chooser was handled, or with why it never was. Never rejects. */
  outcome: Promise<FileUploadOutcome>;
  /** Stop a later chooser from taking these files (for a click that failed). */
  cancel: () => void;
}

export async function armFileUploadViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  paths?: string[];
  timeoutMs?: number;
}): Promise<FileUploadArm> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  const timeout = Math.max(500, Math.min(120_000, opts.timeoutMs ?? 120_000));

  state.armIdUpload = bumpUploadArmId();
  const armId = state.armIdUpload;

  const escape = async () => {
    // Playwright removed `FileChooser.cancel()`; best-effort close the chooser instead.
    try {
      await page.keyboard.press("Escape");
    } catch {
      // Best-effort.
    }
  };

  const handleChooser = async (fileChooser: FileChooser): Promise<FileUploadOutcome> => {
    if (state.armIdUpload !== armId) {
      return { status: "superseded" };
    }
    if (!opts.paths?.length) {
      await escape();
      return { status: "refused", error: "paths are required" };
    }
    const uploadPathsResult = await resolveStrictExistingPathsWithinRoot({
      rootDir: DEFAULT_UPLOAD_DIR,
      requestedPaths: opts.paths,
      scopeLabel: `uploads directory (${DEFAULT_UPLOAD_DIR})`,
    });
    if (!uploadPathsResult.ok) {
      await escape();
      return { status: "refused", error: uploadPathsResult.error };
    }
    // setFiles sets the input's files and fires its `input` and `change` itself, as
    // setInputFiles does; firing them again made a page that keeps `value` add the
    // files twice.
    await fileChooser.setFiles(uploadPathsResult.paths);
    return { status: "set" };
  };

  const outcome = page.waitForEvent("filechooser", { timeout }).then(
    (fileChooser) =>
      handleChooser(fileChooser).catch(
        (err: unknown): FileUploadOutcome => ({
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    (): FileUploadOutcome => ({ status: "no_chooser" }),
  );

  return {
    outcome,
    cancel: () => {
      if (state.armIdUpload === armId) {
        state.armIdUpload = bumpUploadArmId();
      }
    },
  };
}

export async function armDialogViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  accept: boolean;
  promptText?: string;
  timeoutMs?: number;
}): Promise<void> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120_000);

  state.armIdDialog = bumpDialogArmId();
  const armId = state.armIdDialog;

  void page
    .waitForEvent("dialog", { timeout })
    .then(async (dialog) => {
      if (state.armIdDialog !== armId) {
        return;
      }
      if (opts.accept) {
        await dialog.accept(opts.promptText);
      } else {
        await dialog.dismiss();
      }
    })
    .catch(() => {
      // Ignore timeouts; the dialog may never appear.
    });
}

export async function waitForDownloadViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  path?: string;
  timeoutMs?: number;
}): Promise<{
  url: string;
  suggestedFilename: string;
  path: string;
}> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120_000);

  state.armIdDownload = bumpDownloadArmId();
  const armId = state.armIdDownload;

  const waiter = createPageDownloadWaiter(page, timeout);
  return await awaitDownloadPayload({ waiter, state, armId, outPath: opts.path });
}

export async function downloadViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref: string;
  path: string;
  timeoutMs?: number;
}): Promise<{
  url: string;
  suggestedFilename: string;
  path: string;
}> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  const timeout = normalizeTimeoutMs(opts.timeoutMs, 120_000);

  const ref = requireRef(opts.ref);
  const outPath = (opts.path ?? "").trim();
  if (!outPath) {
    throw new Error("path is required");
  }

  state.armIdDownload = bumpDownloadArmId();
  const armId = state.armIdDownload;

  const waiter = createPageDownloadWaiter(page, timeout);
  try {
    const locator = refLocator(page, ref);
    try {
      await locator.click({ timeout });
    } catch (err) {
      throw await friendlyError(err, ref, locator, page);
    }
    return await awaitDownloadPayload({ waiter, state, armId, outPath });
  } catch (err) {
    waiter.cancel();
    throw err;
  }
}
