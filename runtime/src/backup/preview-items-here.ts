// What the preview asks about a backup's items beyond their own ids: which are
// here already (`import-items-here.ts`, as the plan asks it), and which lists
// and providers its flows name (`import-other-ids.ts`).

import { canonicalAgentTargets } from "./agent-target-id.js";
import type { StagedArchive } from "./import-archive.js";
import { itemsHere, type ItemsHere, NOTHING_HERE } from "./import-items-here.js";
import { type FlowIdFacts, readFlowIdFacts } from "./import-other-ids.js";
import { bootDefaultWorkspaceTargets, defaultProjectHomeTargets } from "./import-plan.js";
import { isMasterManifestV2, type MasterManifest } from "./manifest.js";

export { assertPlacedFolders } from "./import-folders.js";
export type { FlowIdFacts } from "./import-other-ids.js";

/** The same answer the plan gets, so an item shown as already here is one Keep leaves alone. The oldest format has no plan. */
export function previewItemsHere(params: {
  master: MasterManifest;
  extractDir: string;
  /** The items the preview can restore, by key; the plan sees no others. */
  restorableKeys: ReadonlySet<string>;
  projectIdMap: Readonly<Record<string, string>>;
}): ItemsHere {
  const { master, extractDir } = params;
  if (!isMasterManifestV2(master)) {
    return NOTHING_HERE;
  }
  const entities = master.entities.filter((entity) => params.restorableKeys.has(`${entity.type}:${entity.id}`));
  const bootDefaults = bootDefaultWorkspaceTargets(master, extractDir);
  return itemsHere(
    entities,
    extractDir,
    {
      ...canonicalAgentTargets(entities),
      ...bootDefaults,
      ...defaultProjectHomeTargets(master.projects, params.projectIdMap),
    },
    new Set(Object.keys(bootDefaults)),
  );
}

/** Per flow, what the plan's warnings need from its files; empty for the oldest format, which has no plan to warn in. */
export async function previewFlowIdFacts(
  archive: StagedArchive,
  master: MasterManifest,
): Promise<Map<string, FlowIdFacts>> {
  return isMasterManifestV2(master) ? await readFlowIdFacts(archive, master.entities) : new Map();
}
