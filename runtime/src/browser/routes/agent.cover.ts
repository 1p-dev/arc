import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import type { BrowserRouteContext } from "../server-context.js";
import { readBody, resolveTargetIdFromBody, withPlaywrightRouteContext } from "./agent.shared.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError, toStringOrEmpty } from "./utils.js";

/**
 * `POST /cover { ref, targetId? }`: whether something sits on top of the
 * control a snapshot ref names, and if so the covering element's own snapshot
 * (see ../cover.ts). The goal loop asks it before it presses a control.
 */
export function registerBrowserAgentCoverRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  app.post("/cover", async (req, res) => {
    const body = readBody(req);
    const ref = toStringOrEmpty(body.ref);
    if (!ref) {
      return jsonError(res, 400, "ref is required");
    }
    await withPlaywrightRouteContext({
      req,
      res,
      ctx,
      targetId: resolveTargetIdFromBody(body),
      feature: "cover check",
      run: async ({ profileCtx, cdpUrl, tab, pw }) => {
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          return jsonError(res, 501, "existing-session browsers cannot say what covers a control.");
        }
        res.json({
          ok: true,
          targetId: tab.targetId,
          ...(await pw.coverViaPlaywright({ cdpUrl, targetId: tab.targetId, ref })),
        });
      },
    });
  });
}
