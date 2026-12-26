import { workspaceList } from "../workspaces/manager.js";
import { getContextSourceResourceBindings } from "./service.js";
import { listMissingFoldSources } from "./store.js";

/**
 * A source whose Fold project is gone stays when it is the search index of a
 * Workspace or a Memory Space, since it belongs to that and not to the
 * catalogue. This says which one it is, and why the source stays.
 */
export type KeptMissingSource = {
  id: string;
  name: string;
  reason: string | null;
  since: string | null;
  backing: { kind: "workspace" | "memory_space"; id: string; name: string };
  /** Why it stays and what there is to do, in words. */
  note: string;
};

function describeKeptSource(backing: KeptMissingSource["backing"]): string {
  return backing.kind === "workspace"
    ? `Kept: it is the search index of the Workspace "${backing.name}", whose Fold project no longer exists. ` +
        "Nothing needs doing. This doesn't change the Workspace or its files; they just aren't in semantic search. " +
        "Searches that reach this Workspace say so."
    : `Kept: it is the search index of the Memory Space "${backing.name}", whose Fold project no longer exists. ` +
        `Give the Memory Space a new index with memory_system_attach_fold (slug "${backing.name}").`;
}

export async function listKeptMissingSources(): Promise<KeptMissingSource[]> {
  const missing = listMissingFoldSources();
  if (missing.length === 0) {
    return [];
  }
  const bindings = getContextSourceResourceBindings("main");
  const workspaceNames = new Map((await workspaceList()).map((workspace) => [workspace.id, workspace.name]));
  const backingOf = (sourceId: string): KeptMissingSource["backing"] | null => {
    // A Memory Space first, as the search policy reads a source that is both.
    const memory = bindings.memories.find((binding) => binding.sourceId === sourceId);
    if (memory) {
      return { kind: "memory_space", id: memory.memoryId, name: memory.name ?? memory.memoryId };
    }
    const id = bindings.workspaces.find((binding) => binding.sourceId === sourceId)?.workspaceId;
    return id ? { kind: "workspace", id, name: workspaceNames.get(id) ?? id } : null;
  };
  return missing.flatMap((source) => {
    const backing = backingOf(source.id);
    return backing
      ? [
          {
            id: source.id,
            name: source.name,
            reason: source.availabilityReason,
            since: source.availabilityCheckedAt,
            backing,
            note: describeKeptSource(backing),
          },
        ]
      : [];
  });
}
