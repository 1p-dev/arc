/**
 * The Sidekick browser extensions, by id. THE one place they are written.
 *
 * A Chromium extension's id is the fingerprint of the signing key in its
 * manifest (`browser/chromium/src/manifest.config.ts` in the Sidekick
 * repository), so it is the same on every install, every update and every
 * instance. Three checks on the platform read it and they must never disagree:
 * the gateway lets these origins frame its Sidekick presentations
 * (`gateway/sidekick-extension-origins.ts`) and open its WebSocket
 * (`gateway/origin-check.ts`, where the extension's node connection arrives),
 * and the page acts on messages from these origins alone
 * (`ui/src/lib/sidekick-frame.ts`, which imports this file through the
 * `@sidekick-ids` alias). A disagreement is a blank side panel, or a connection
 * the gateway refuses every few seconds, that nothing in the extension explains.
 *
 * TO CHANGE IT, EDIT THIS ARRAY AND NOTHING ELSE. The two cases that need it:
 *
 * - **The Chrome Web Store issues its own id** when the extension is first
 *   published, which is not the one our key produces. Add it here, ship, and
 *   only then let the listing go live: an installed extension whose id is not
 *   in this list finds the panel blank and its connection refused. Keeping both ids is correct for as
 *   long as anyone runs an unpacked build beside a store one.
 * - **Another engine.** A Firefox or Safari build has an id of its own and
 *   joins the list when it exists.
 *
 * Nothing here is a secret: an id is public, and it authorises nothing on its
 * own. It names which extension the page will talk to, and the gateway's
 * `ui.frameAncestors` and `gateway.controlUi.allowedOrigins` settings still add
 * origins beyond these per instance.
 */
export const SIDEKICK_EXTENSION_IDS: readonly string[] = [
  // The pinned development and unpacked build, from `key` in the manifest.
  "mgbdfalmfeebcdbdkcjpjiekeebegdfb",
  // The Chrome Web Store item published by Generation One Malta Limited,
  // created on 2026-10-26. It arrives here before the listing goes live,
  // which is the whole reason this array exists.
  "ecdpgfpopkcokiccodcgangjmopnppnp",
  // The earlier publisher's store item, created on 2026-09-20. Kept only so
  // a copy already installed from it keeps its panel until its people move to
  // the Generation One item (rename ruling 47); remove it then.
  "flnabefpklgfgenlnjgkibgiieliholn",
];

/** The same extensions as origins, which is how both sides compare them. */
export const SIDEKICK_EXTENSION_ORIGINS: readonly string[] = SIDEKICK_EXTENSION_IDS.map(
  (id) => `chrome-extension://${id}`,
);

/** Whether an origin is one of ours, compared whole: a path or a suffix is a
 *  different origin wearing the name. */
export function isSidekickExtensionOrigin(origin: string): boolean {
  return SIDEKICK_EXTENSION_ORIGINS.includes(origin);
}
