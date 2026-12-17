import OPTIONAL_ADDONS_JSON from "./optional-addons.json" with { type: "json" };

/**
 * Canon fact: the bundled add-ons that private builds carry and a public tree may leave out.
 *
 * `runtime/extensions/<id>/` holds each one. The public tree drops the folders, so nothing the build or the gateway
 * boot reads may need them: they load only when the folder is there (the gateway discovers a bundled plugin by its
 * folder, an operator mount supplies the same add-on on a hosted install), and every test that needs one is skipped
 * while its folder is absent (`test/helpers/optional-addons.ts`). The ids live in JSON so the generator scripts
 * (`scripts/lib/optional-addons.mjs`), which plain Node runs, read the same list.
 */
export const OPTIONAL_ADDON_IDS: readonly string[] = OPTIONAL_ADDONS_JSON.ids;

export function isOptionalAddonId(id: string): boolean {
  return OPTIONAL_ADDON_IDS.includes(id);
}
