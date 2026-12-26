// A flow names a contact list, and may name a flow provider, by its id. When an
// import finds the backup's list or provider here under another id, a flow it
// brings no longer finds it: it would contact nobody, or never start. The same
// goes for a provider that gets a new id, because a provider of another
// workspace here has its own: a provider starts only flows of its own workspace
// (`emitProviderEvent`), so the flow finds none, never the other one. The files
// of a built flow are sealed, so the plan says so instead of changing them.

import { MAX_IN_MEMORY_ENTRY_BYTES, type StagedArchive } from "./import-archive.js";
import { BUILT_IN_LISTS } from "./import-items-here.js";
import type { EntityDiff } from "./import-types.js";
import type { ManifestEntity } from "./manifest.js";
import { flowArchiveSegment } from "./pack.js";
import type { ImportWarning, PlannedEntity } from "./planner.js";

/** The most of one flow file that is searched; a larger one leaves the flow's answer open. */
const MAX_SEARCHED_BYTES = Math.min(16 * 1024 * 1024, MAX_IN_MEMORY_ENTRY_BYTES);

/** What the preview reads from a flow's files for the warnings below. */
export type FlowIdFacts = Pick<EntityDiff, "namedIds" | "neverBuilt">;

/**
 * Which of the backup's contact lists and flow providers each flow names by id
 * anywhere in its files, and whether it was ever built. The ids are absent for
 * a flow with a file that cannot be searched: whether it names one is not known.
 */
export async function readFlowIdFacts(
  archive: Pick<StagedArchive, "entries" | "has" | "readBuffer">,
  entities: readonly ManifestEntity[],
): Promise<Map<string, FlowIdFacts>> {
  // A built-in list has the same id everywhere, and most flows name the Main one.
  const ids = entities.flatMap(({ type, id }) =>
    (type === "contactList" && !BUILT_IN_LISTS.has(id)) || type === "flowProvider" ? [id] : [],
  );
  const facts = new Map<string, FlowIdFacts>();
  if (ids.length === 0) {
    return facts;
  }
  for (const flow of entities.filter((entity) => entity.type === "flow")) {
    const folder = `flows/${flowArchiveSegment(flow.id)}/`;
    const namedIds = await idsNamedIn(archive, folder, ids);
    facts.set(flow.id, {
      ...(namedIds ? { namedIds } : {}),
      ...(archive.has(`${folder}build.json`) ? {} : { neverBuilt: true as const }),
    });
  }
  return facts;
}

/** The ids that appear in the files under a folder of the archive; null when one cannot be searched. */
async function idsNamedIn(
  archive: Pick<StagedArchive, "entries" | "readBuffer">,
  folder: string,
  ids: readonly string[],
): Promise<string[] | null> {
  const found = new Set<string>();
  try {
    for (const file of archive.entries(folder)) {
      // The runtime copied into a build is Arc's own code.
      if (file.includes("/node_modules/")) {
        continue;
      }
      const content = await archive.readBuffer(file, MAX_SEARCHED_BYTES);
      for (const id of ids) {
        if (!found.has(id) && content.includes(id)) {
          found.add(id);
        }
      }
    }
  } catch {
    return null;
  }
  return [...found];
}

/**
 * One warning for each list or provider of the backup that a flow the plan
 * brings names, or may name, by an id it does not have here: it is here under
 * another one (`hereByKey`), or comes in under a new one. One that is here
 * counts also when the operator left it out: the flow comes without it.
 */
export function otherIdWarnings(input: {
  plan: readonly PlannedEntity[];
  diff: readonly EntityDiff[];
  hereByKey: Readonly<Record<string, string>>;
}): ImportWarning[] {
  const itemByKey = new Map(input.diff.map((item) => [`${item.type}:${item.id}`, item]));
  const flows = input.plan
    .filter(({ type, operation }) => type === "flow" && (operation === "create" || operation === "overwrite"))
    .map((flow) => itemByKey.get(flow.sourceKey));
  const createdAs = new Map(
    input.plan.filter(({ operation }) => operation === "create").map((entity) => [entity.sourceKey, entity.targetId]),
  );
  return input.diff.flatMap((item): ImportWarning[] => {
    if (item.type !== "contactList" && item.type !== "flowProvider") {
      return [];
    }
    const itemKey = `${item.type}:${item.id}`;
    const here = input.hereByKey[itemKey];
    const targetId = here ?? createdAs.get(itemKey);
    const users = flows.filter((flow) => flow?.namedIds?.includes(item.id) ?? true);
    if (!targetId || targetId === item.id || users.length === 0) {
      return [];
    }
    const code =
      item.type === "contactList" ? "contact_list_other_id" : here ? "flow_provider_other_id" : "flow_provider_new_id";
    const neverBuilt = users.every((flow) => flow?.neverBuilt === true);
    return [
      {
        code,
        entityKey: itemKey,
        targetId,
        sourceName: item.name,
        ...(neverBuilt ? { neverBuilt: true as const } : {}),
        blocking: false,
      },
    ];
  });
}
