/**
 * The Easy Rider browser extensions, by origin, as every instance allows them
 * to frame its Rider presentations (planning/easy-rider/EXTENSION.md).
 *
 * A Chromium extension's id is fixed by the signing key in its manifest
 * (browser/chromium/src/manifest.config.ts in the Rider repository), so the
 * origin is the same on every install, every update and every instance. That
 * is why it is a platform default rather than a per-instance setting: a
 * customer's instance frames the same extension the operator's does, and
 * nobody edits a config to make the side panel work. `ui.frameAncestors`
 * stays for origins beyond these.
 *
 * The page trusts the same list from its own side (ui/src/lib/rider-frame.ts,
 * RIDER_EXTENSION_ORIGINS): the CSP here says who may frame the page, the pin
 * there says whose messages the page acts on. One list split by the wire; a
 * Firefox or Safari build joins both when it exists.
 */
export const RIDER_EXTENSION_ORIGINS: readonly string[] = ["chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb"];
