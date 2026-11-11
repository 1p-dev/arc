/**
 * Tool group names an older build used, and the name each group has now.
 *
 * `coder` was `worker` under a second name: the same template, kept so that
 * agents already grouped under it were not disturbed. The group went on
 * 2026-11-11 (agent profiles, phase 4). The name is still out there, so it is
 * read as `worker` wherever a group name comes in from outside this build:
 *
 * - an override an older build stored in plugin-state.json (`toolConfig`),
 *   and one it stores again during a rollback;
 * - a save from a web interface tab loaded before the roll, and a permission
 *   request made before it.
 *
 * It is never written. Every writer stores the current name, which every
 * earlier build knows too, so a rollback resolves the same tools.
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
