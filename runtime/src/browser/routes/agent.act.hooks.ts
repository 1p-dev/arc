import { evaluateChromeMcpScript, uploadChromeMcpFile } from "../chrome-mcp.js";
import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import type { FileUploadOutcome } from "../pw-tools-core.downloads.js";
import type { BrowserRouteContext } from "../server-context.js";
import { readBody, requirePwAi, resolveTargetIdFromBody, withRouteTabContext } from "./agent.shared.js";
import { DEFAULT_UPLOAD_DIR, resolveExistingPathsWithinRoot } from "./path-output.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError, toBoolean, toNumber, toStringArray, toStringOrEmpty } from "./utils.js";

/** How long an upload with `ref` waits for the click to open a file chooser, unless timeoutMs says. */
export const DEFAULT_UPLOAD_CLICK_CHOOSER_TIMEOUT_MS = 5_000;

export const UPLOAD_ARMED_NOTE = "Armed only: no file is attached until a click opens the file chooser.";

export function describeUploadClickFailure(
  ref: string,
  outcome: Exclude<FileUploadOutcome, { status: "set" }>,
): string {
  switch (outcome.status) {
    case "no_chooser":
      return `clicking ${ref} opened no file chooser; pass the file input as selector or inputRef`;
    case "superseded":
      return `clicking ${ref} opened a file chooser, but a later upload took it over`;
    case "refused":
    case "failed":
      return `clicking ${ref} opened a file chooser, but the files were not set: ${outcome.error}`;
  }
}

export function registerBrowserAgentActHookRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  app.post("/hooks/file-chooser", async (req, res) => {
    const body = readBody(req);
    const targetId = resolveTargetIdFromBody(body);
    const ref = toStringOrEmpty(body.ref) || undefined;
    const inputRef = toStringOrEmpty(body.inputRef) || undefined;
    const element = toStringOrEmpty(body.element) || undefined;
    const frame = toStringOrEmpty(body.frame) || undefined;
    const paths = toStringArray(body.paths) ?? [];
    const timeoutMs = toNumber(body.timeoutMs);
    if (!paths.length) {
      return jsonError(res, 400, "paths are required");
    }
    if (frame && !element) {
      return jsonError(res, 400, "frame needs element: the file input to find inside that frame");
    }

    await withRouteTabContext({
      req,
      res,
      ctx,
      targetId,
      run: async ({ profileCtx, cdpUrl, tab }) => {
        const uploadPathsResult = await resolveExistingPathsWithinRoot({
          rootDir: DEFAULT_UPLOAD_DIR,
          requestedPaths: paths,
          scopeLabel: `uploads directory (${DEFAULT_UPLOAD_DIR})`,
        });
        if (!uploadPathsResult.ok) {
          res.status(400).json({ error: uploadPathsResult.error });
          return;
        }
        const resolvedPaths = uploadPathsResult.paths;

        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          if (element) {
            return jsonError(
              res,
              501,
              "existing-session file uploads do not support element selectors; use ref/inputRef.",
            );
          }
          if (resolvedPaths.length !== 1) {
            return jsonError(res, 501, "existing-session file uploads currently support one file at a time.");
          }
          const uid = inputRef || ref;
          if (!uid) {
            return jsonError(res, 501, "existing-session file uploads require ref or inputRef.");
          }
          await uploadChromeMcpFile({
            profileName: profileCtx.profile.name,
            userDataDir: profileCtx.profile.userDataDir,
            targetId: tab.targetId,
            uid,
            filePath: resolvedPaths[0] ?? "",
          });
          return res.json({ ok: true });
        }

        const pw = await requirePwAi(res, "file chooser hook");
        if (!pw) {
          return;
        }

        if (inputRef || element) {
          if (ref) {
            return jsonError(res, 400, "ref cannot be combined with inputRef/element");
          }
          await pw.setInputFilesViaPlaywright({
            cdpUrl,
            targetId: tab.targetId,
            inputRef,
            element,
            frame,
            paths: resolvedPaths,
          });
          return res.json({ ok: true });
        }
        if (!ref) {
          // Two-step flow: the files wait for a chooser the agent's next click opens.
          await pw.armFileUploadViaPlaywright({
            cdpUrl,
            targetId: tab.targetId,
            paths: resolvedPaths,
            timeoutMs: timeoutMs ?? undefined,
          });
          return res.json({ ok: true, armed: true, note: UPLOAD_ARMED_NOTE });
        }
        // Click-to-open: answer only once the chooser the click opened has the files.
        const arm = await pw.armFileUploadViaPlaywright({
          cdpUrl,
          targetId: tab.targetId,
          paths: resolvedPaths,
          timeoutMs: timeoutMs ?? DEFAULT_UPLOAD_CLICK_CHOOSER_TIMEOUT_MS,
        });
        try {
          await pw.clickViaPlaywright({
            cdpUrl,
            targetId: tab.targetId,
            ref,
          });
        } catch (err) {
          arm.cancel();
          throw err;
        }
        const outcome = await arm.outcome;
        if (outcome.status === "set") {
          return res.json({ ok: true });
        }
        return jsonError(res, 409, describeUploadClickFailure(ref, outcome));
      },
    });
  });

  app.post("/hooks/dialog", async (req, res) => {
    const body = readBody(req);
    const targetId = resolveTargetIdFromBody(body);
    const accept = toBoolean(body.accept);
    const promptText = toStringOrEmpty(body.promptText) || undefined;
    const timeoutMs = toNumber(body.timeoutMs);
    if (accept === undefined) {
      return jsonError(res, 400, "accept is required");
    }

    await withRouteTabContext({
      req,
      res,
      ctx,
      targetId,
      run: async ({ profileCtx, cdpUrl, tab }) => {
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          if (timeoutMs) {
            return jsonError(res, 501, "existing-session dialog handling does not support timeoutMs.");
          }
          await evaluateChromeMcpScript({
            profileName: profileCtx.profile.name,
            userDataDir: profileCtx.profile.userDataDir,
            targetId: tab.targetId,
            fn: `() => {
              const state = (window.__playerOneDialogHook ??= {});
              if (!state.originals) {
                state.originals = {
                  alert: window.alert.bind(window),
                  confirm: window.confirm.bind(window),
                  prompt: window.prompt.bind(window),
                };
              }
              const originals = state.originals;
              const restore = () => {
                window.alert = originals.alert;
                window.confirm = originals.confirm;
                window.prompt = originals.prompt;
                delete window.__playerOneDialogHook;
              };
              window.alert = (...args) => {
                try {
                  return undefined;
                } finally {
                  restore();
                }
              };
              window.confirm = (...args) => {
                try {
                  return ${accept ? "true" : "false"};
                } finally {
                  restore();
                }
              };
              window.prompt = (...args) => {
                try {
                  return ${accept ? JSON.stringify(promptText ?? "") : "null"};
                } finally {
                  restore();
                }
              };
              return true;
            }`,
          });
          return res.json({ ok: true });
        }
        const pw = await requirePwAi(res, "dialog hook");
        if (!pw) {
          return;
        }
        await pw.armDialogViaPlaywright({
          cdpUrl,
          targetId: tab.targetId,
          accept,
          promptText,
          timeoutMs: timeoutMs ?? undefined,
        });
        res.json({ ok: true });
      },
    });
  });
}
