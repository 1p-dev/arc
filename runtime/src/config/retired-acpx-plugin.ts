/**
 * The acpx plugin, deleted when Arc's own ACP client (backend `arc`, `acp/harness-client/`) took over every harness
 * session (harness agents round, 21 Nov 2026). A stored config may still name it: its entry under `plugins.entries`
 * and its name in `plugins.allow` or `plugins.deny`. The boot's legacy migration drops them (`legacy.rules.ts`,
 * `legacy.migrations.part-3.ts`); until it has, validation reads them as a removed plugin's and only warns. The name
 * stays in the loaded lists, so a write that drops it, the boot's first, changes the lists the file holds.
 */

export const RETIRED_ACPX_PLUGIN_ID = "acpx";

export const RETIRED_ACPX_NOTE = "Arc's own ACP client runs every coding harness session now";
