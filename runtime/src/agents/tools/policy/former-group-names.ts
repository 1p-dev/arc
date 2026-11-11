/**
 * Tool group names an older build used, and the name each group has now.
 *
 * `coder` was `worker` under a second name: the same template, kept so that
 * agents already grouped under it were not disturbed. The group went on
 * 2026-11-11 (agent profiles, phase 4). The name is still out there, so it is
 * read as `worker` wherever a group name comes in from outside this build:
 *
 * - an override stored in plugin-state.json (`toolConfig`) before this
 *   release, which is still read where the tool config migration has not
 *   rewritten it: by the load when the migration could not be stored, and by
 *   a save or a clear after that;
 * - a save from a web interface tab loaded before the release, and a
 *   permission request made before it.
 *
 * No writer stores it for an agent that was not under it: a save stores the
 * current name. The one place it is written back is a save of an entry still
 * under it while the tool config migration is not stored, where it is the
 * record that migration reads (`groupNameToStore` in
 * `registry/agent-tool-config.ts`).
 *
 * A dynamic tool's `availableToGroups` is NOT read through this. Two groups
 * read as one would hand each group's tools to the other's agents, so the
 * tool config migration re-aims a tool that names a former group at that
 * group's agents by id (`registry/former-group-dynamic-tools.ts`), and the
 * catalogue matches group names as they are written.
 *
 * No imports, so the migration can read it without loading the group
 * templates.
 */
const FORMER_TOOL_GROUP_NAMES: ReadonlyMap<string, string> = new Map([["coder", "worker"]]);

/** The name a tool group has now: a former name gives its group's, any other name comes back as it is. */
export function currentToolGroupName(name: string): string {
  return FORMER_TOOL_GROUP_NAMES.get(name) ?? name;
}
