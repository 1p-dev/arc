/**
 * `site.settings.get` / `site.settings.set` -- the operator's site identity:
 * name, description, and the logo and icon sources. Branding's colours were
 * retired on 2026-10-13 (private-repo/1p/plans/ui-shell/ B66), and the topbar wordmark
 * (`topbarLogoDataUrl`) with them (B69): `set` still answers ok to a patch that
 * names them and ignores those keys, so an old cached Branding page gets no
 * error (`writeSiteSettings`).
 *
 * Both handlers answer with the CLIENT shape (`toClientSettings`), which is
 * deliberately not the stored one: the heavy base64 image dataURLs never go on
 * the wire, and the UI renders each from its hosted `/__branding__/<file>`
 * instead, cache-busted by `updatedAt`.
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/site-settings.ts`);
 * the bodies are the plugin's and both methods keep their WRITE scope
 * (`method-scopes.ts`). The registrar took the state dir as an argument, which
 * `plugin/index.ts` filled from `api.runtime.state.resolveStateDir` -- that is
 * `config/paths.ts`'s `resolveStateDir`, and `resolvePlayerOneStateDir` is literally
 * a call to it, so resolving through the canon here is the same directory and
 * not a behaviour change.
 */
import { readBrandingIndex } from "../../branding/materialise.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { readSiteSettings, toClientSettings, writeSiteSettings } from "../../platform/site-settings.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

export const siteSettingsHandlers: GatewayRequestHandlers = {
  "site.settings.get": async ({ respond }) => {
    const stateDir = resolvePlayerOneStateDir();
    try {
      const settings = await readSiteSettings(stateDir);
      respond(true, { settings: toClientSettings(settings, await readBrandingIndex(stateDir)) });
    } catch (error) {
      respond(false, undefined, {
        code: "site_settings_get_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "site.settings.set": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may update site settings.",
      });
      return;
    }
    const stateDir = resolvePlayerOneStateDir();
    try {
      const next = await writeSiteSettings(stateDir, (params?.settings ?? params ?? {}) as never);
      const settings = toClientSettings(next, await readBrandingIndex(stateDir));
      respond(true, { settings });
    } catch (error) {
      respond(false, undefined, {
        code: "site_settings_set_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
