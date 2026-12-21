/**
 * The catalogue capabilities this build has: names a hosted catalogue can test
 * for in a row's `defaultFrom` block (catalogue-format.ts), so a claim such as
 * a provider's recommended model reaches only builds that contain the code it
 * depends on. A name is added in the same change as that code, so a revert of
 * the change removes it too; a build without the name reads the row as if the
 * block were not there. The version number is not used for this: development
 * builds pass every version floor, and a release cut from an older branch can
 * carry a newer number without the code.
 */
export const RUNTIME_CATALOGUE_CAPABILITIES: ReadonlySet<string> = new Set(["default-model-fallback"]);
