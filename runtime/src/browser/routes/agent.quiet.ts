import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import { clampQuiet } from "../quiet.js";
import type { BrowserRouteContext } from "../server-context.js";
import { readBody, resolveTargetIdFromBody, withPlaywrightRouteContext } from "./agent.shared.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError } from "./utils.js";

/**
 * `POST /quiet { targetId?, quietMs?, maxMs? }`: waits until the page's DOM has had no mutation for
 * `quietMs` (300 ms by default), or `maxMs` (2 s, at most 5 s) has passed, and says which
 * (see ../quiet.ts). The goal loop asks it after typing, where a live search re-renders its results.
 */
export function registerBrowserAgentQuietRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  app.post("/quiet", async (req, res) => {
    const body = readBody(req);
    const options = clampQuiet(body);
    await withPlaywrightRouteContext({
      req,
      res,
      ctx,
      targetId: resolveTargetIdFromBody(body),
      feature: "quiet wait",
      run: async ({ profileCtx, cdpUrl, tab, pw }) => {
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          return jsonError(res, 501, "existing-session browsers cannot say when a page is quiet.");
        }
        res.json({
          ok: true,
          targetId: tab.targetId,
          ...(await pw.quietViaPlaywright({ cdpUrl, targetId: tab.targetId, ...options })),
        });
      },
    });
  });
}
