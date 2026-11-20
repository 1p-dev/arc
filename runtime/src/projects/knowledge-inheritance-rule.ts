/**
 * The knowledge-inheritance rule (private-repo/1p/plans/projects/sections/07-project-parents.md section
 * 1), as one pure function. It is the only implementation of the rule: the
 * resolvers, the Knowledge page and `inheritance_update` all reach it through
 * `knowledge-inheritance.ts`, which gathers the facts.
 *
 * Order the levels `none < use < manage`:
 *
 *   eff(P, i)       = max(direct(P, i), inherited(P, i))
 *   inherited(P, i) = none                                  if P has no parent or passOn(parent(P), i) is off
 *                   = min(eff(parent(P), i), setting(P, i)) otherwise
 *
 * where `setting` is `use`, `none` or "follow" (null), and follow caps nothing.
 * `passOn` is the level's stored switch, or `passOnByDefault` when it stored
 * none: on, except the level's own default Workspace.
 * Global links stay outside the recursion: an agent's access is
 * `max(eff(P, i), global(i))`, which the resolvers take, and nothing here sees
 * a Global link. Nothing flows up or sideways, because a level only ever reads
 * the level above it.
 */

export type KnowledgeItemType = "memory" | "workspace" | "source";

export type KnowledgeAccess = "use" | "manage";

/** One project's own setting for one item; absent fields are the defaults. */
export type KnowledgeSetting = {
  /** Pass the item on to sub-projects. The default is `passOnByDefault`. */
  passOn: boolean;
  /** This project's cap on the item it inherits. Null follows the level above. */
  inheritedAccess: "use" | "none" | null;
  /**
   * `named`: the item stays connected and reachable, but `context_search`
   * searches it only when a call names it in `sources`. `auto`: searched
   * automatically, said outright, which an item searched only when named
   * until a project switches it (a repository space) needs. Null or absent:
   * the item's default (`readNamedOnlyItemIds`). Search only; access and saves
   * are unchanged.
   */
  searchMode?: KnowledgeSearchMode | null;
};

/** How a project's searches use an item, as a setting stores it. */
export type KnowledgeSearchMode = "named" | "auto";

/** A stored or carried search mode, read strictly: anything else is no setting. */
export function knowledgeSearchModeOf(value: unknown): KnowledgeSearchMode | null {
  return value === "named" || value === "auto" ? value : null;
}

/** A search mode as a snapshot, backup or import carries it: the field only when there is one. */
export function searchModeCarried(value: unknown): { searchMode?: KnowledgeSearchMode } {
  const searchMode = knowledgeSearchModeOf(value);
  return searchMode ? { searchMode } : {};
}

/** One level of the tree, as the rule reads it. */
export type KnowledgeLevel = {
  projectId: string;
  projectName: string;
  /** The level's own connections; a Fold source edge counts as `use`. */
  direct: ReadonlyMap<string, KnowledgeAccess>;
  settings: ReadonlyMap<string, KnowledgeSetting>;
  /** The level's own default Workspace (`projects.default_workspace_id`), which it does not pass on by default. */
  defaultWorkspaceId: string | null;
};

export type InheritedKnowledgeItem = {
  itemType: KnowledgeItemType;
  itemId: string;
  /** What this project gets from above after its own setting. */
  access: KnowledgeAccess | "none";
  /** The most the level above allows: eff(parent, item). */
  ceiling: KnowledgeAccess;
  /** The highest level, from the origin down to the parent, already at the ceiling. */
  ceilingProjectId: string;
  ceilingProjectName: string;
  /** The nearest level that connects the item directly and passes it all the way down. */
  fromProjectId: string;
  fromProjectName: string;
  /** Distance to the origin: 1 = parent, 2 = grandparent. */
  depth: number;
  /** This project's own setting; null follows the level above. */
  setting: "use" | "none" | null;
};

type Level = KnowledgeAccess | "none";

const RANK: Record<Level, number> = { none: 0, use: 1, manage: 2 };

export function higherKnowledgeAccess(left: Level, right: Level): Level {
  return RANK[left] >= RANK[right] ? left : right;
}

export function lowerKnowledgeAccess(left: Level, right: Level): Level {
  return RANK[left] <= RANK[right] ? left : right;
}

/** Whether `have` reaches at least `want`. */
export function knowledgeAccessCovers(have: Level, want: Level): boolean {
  return RANK[have] >= RANK[want];
}

function settingCap(setting: KnowledgeSetting | undefined): Level {
  return setting?.inheritedAccess ?? "manage";
}

/**
 * Whether a project passes an item on when it has stored no switch for it.
 * Every item does, except the project's own default Workspace: its working
 * files stay with it until the operator switches them on (operator ruling
 * 2026-11-01). The only statement of that default; the settings store keeps
 * its rows as exceptions to it.
 */
export function passOnByDefault(
  itemType: KnowledgeItemType,
  itemId: string,
  defaultWorkspaceId: string | null,
): boolean {
  return !(itemType === "workspace" && itemId === defaultWorkspaceId);
}

function passesOn(level: KnowledgeLevel, itemType: KnowledgeItemType, itemId: string): boolean {
  return level.settings.get(itemId)?.passOn ?? passOnByDefault(itemType, itemId, level.defaultWorkspaceId);
}

/**
 * Every item that reaches the last level from above, keyed by item id,
 * including those the last level removed (`access: "none"`). `levels` runs from
 * the top-level project down to the target; a single level inherits nothing.
 */
export function resolveInheritance(
  levels: readonly KnowledgeLevel[],
  itemType: KnowledgeItemType,
): Map<string, InheritedKnowledgeItem> {
  const result = new Map<string, InheritedKnowledgeItem>();
  if (levels.length < 2) {
    return result;
  }
  const targetIndex = levels.length - 1;
  const target = levels[targetIndex];
  const parentIndex = targetIndex - 1;
  const itemIds = new Set<string>();
  for (const level of levels.slice(0, targetIndex)) {
    for (const itemId of level.direct.keys()) {
      itemIds.add(itemId);
    }
  }
  for (const itemId of itemIds) {
    // eff at each level above the target, top down.
    const eff: Level[] = [];
    for (let index = 0; index < targetIndex; index += 1) {
      const level = levels[index];
      const own = level.direct.get(itemId) ?? "none";
      const inherited =
        index === 0 || !passesOn(levels[index - 1], itemType, itemId)
          ? "none"
          : lowerKnowledgeAccess(eff[index - 1], settingCap(level.settings.get(itemId)));
      eff.push(higherKnowledgeAccess(own, inherited));
    }
    const ceiling = eff[parentIndex];
    if (ceiling === "none" || !passesOn(levels[parentIndex], itemType, itemId)) {
      continue;
    }
    // The origin: walk up from the parent while a level has no direct
    // connection. Reaching the target means every level passed on and stayed
    // above none, so the walk ends at a level that connects it directly.
    let originIndex = parentIndex;
    while (originIndex > 0 && !levels[originIndex].direct.has(itemId)) {
      originIndex -= 1;
    }
    let ceilingIndex = originIndex;
    while (ceilingIndex < parentIndex && eff[ceilingIndex] !== ceiling) {
      ceilingIndex += 1;
    }
    const setting = target.settings.get(itemId)?.inheritedAccess ?? null;
    result.set(itemId, {
      itemType,
      itemId,
      access: lowerKnowledgeAccess(ceiling, settingCap(target.settings.get(itemId))),
      ceiling,
      ceilingProjectId: levels[ceilingIndex].projectId,
      ceilingProjectName: levels[ceilingIndex].projectName,
      fromProjectId: levels[originIndex].projectId,
      fromProjectName: levels[originIndex].projectName,
      depth: targetIndex - originIndex,
      setting,
    });
  }
  return result;
}
