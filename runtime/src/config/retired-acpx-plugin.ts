/**
 * The acpx plugin, deleted when Arc's own ACP client (backend `arc`, `acp/harness-client/`) took over every harness
 * session (harness agents round, 21 Nov 2026). A stored config may still name it: its entry under `plugins.entries`
 * and its name in `plugins.allow` or `plugins.deny`, and a `plugins.load.paths` entry for its extension folder, gone
 * from the image (`/app/dist/extensions/acpx` on a hosted install, A-1126-25). The boot's legacy migration drops them (`legacy.rules.ts`,
 * `legacy.migrations.part-3.ts`); until it has, validation reads them as a removed plugin's and only warns. The name
 * stays in the loaded lists, so a write that drops it, the boot's first, changes the lists the file holds.
 */

export const RETIRED_ACPX_PLUGIN_ID = "acpx";

export const RETIRED_ACPX_NOTE = "Arc's own ACP client runs every coding harness session now";

/**
 * A `plugins.load.paths` entry for the acpx extension's folder: a path whose last part is `acpx`. The folder is gone
 * from every image, so the path is "not found" and, left alone, refused the whole config (A-1126-25, 26 Nov 2026).
 */
export function isRetiredAcpxLoadPath(entry: unknown): boolean {
  if (typeof entry !== "string") {
    return false;
  }
  const parts = entry
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.at(-1) === RETIRED_ACPX_PLUGIN_ID;
}
