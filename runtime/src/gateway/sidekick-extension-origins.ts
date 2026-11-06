/**
 * The Sidekick browser extensions, by origin, as every instance allows them
 * to frame its Sidekick presentations (private-repo/1p/plans/sidekick/sections/30-extension.md).
 *
 * The ids themselves live in `infra/sidekick-extension-ids.ts`, which is the one
 * place they are written and the one place to edit when the store issues its
 * own or another engine joins. An extension's id is fixed by the signing key
 * in its manifest (browser/chromium/src/manifest.config.ts in the Sidekick
 * repository), so the origin is the same on every install and instance. That
 * is why it is a platform default rather than a per-instance setting: a
 * customer's instance frames the same extension the operator's does, and
 * nobody edits a config to make the side panel work. `ui.frameAncestors`
 * stays for origins beyond these.
 *
 * The page trusts the same list from its own side (ui/src/lib/sidekick-frame.ts,
 * SIDEKICK_EXTENSION_ORIGINS): the CSP here says who may frame the page, the pin
 * there says whose messages the page acts on. One list split by the wire; a
 * Firefox or Safari build joins both when it exists.
 */
export { SIDEKICK_EXTENSION_ORIGINS } from "../infra/sidekick-extension-ids.js";
