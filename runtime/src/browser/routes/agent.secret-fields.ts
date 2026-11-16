import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import { SECRET_FIELDS_MAX_REFS } from "../secret-fields.js";
import type { BrowserRouteContext } from "../server-context.js";
import { readBody, resolveTargetIdFromBody, withPlaywrightRouteContext } from "./agent.shared.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError, toStringArray } from "./utils.js";

/**
 * `POST /secret-fields { refs, targetId? }`: for each snapshot ref, whether its
 * element is a password input or is marked `autocomplete` for a secret (see
 * secret-fields.ts). `null` where the element could not be asked. The goal loop
 * asks it before a click, about the fields that hold a value it did not type.
 */
export function registerBrowserAgentSecretFieldRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  app.post("/secret-fields", async (req, res) => {
    const body = readBody(req);
    const refs = toStringArray(body.refs) ?? [];
    if (refs.length === 0 || refs.length > SECRET_FIELDS_MAX_REFS) {
      return jsonError(res, 400, `refs takes 1 to ${SECRET_FIELDS_MAX_REFS} snapshot refs`);
    }
    await withPlaywrightRouteContext({
      req,
      res,
      ctx,
      targetId: resolveTargetIdFromBody(body),
      feature: "secret fields",
      run: async ({ profileCtx, cdpUrl, tab, pw }) => {
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          return jsonError(res, 501, "existing-session browsers cannot say which fields hold a secret.");
        }
        const secret = await pw.secretFieldsViaPlaywright({ cdpUrl, targetId: tab.targetId, refs });
        res.json({ ok: true, targetId: tab.targetId, isSecret: secret });
      },
    });
  });
}
