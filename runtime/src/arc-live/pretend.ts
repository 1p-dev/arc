/**
 * Which projects show a pretend arc (D-1127). The operator names them in the config (`arc.pretendProjectIds`, a test
 * project such as Harness Testing); an agent cannot (`pretend-guard.ts`). A pretend project's Live arc is built from
 * the project's own chats and records, and an app opened in it is held inside it (`apps/permissions/pretend-fence.ts`),
 * so a check can press every button there and never touch the real arc's records or the operator's Now.
 *
 * Read from the live config on every ask, so a change applies at once, and a config that cannot be read throws: the
 * fence built on this fails closed.
 */

import { loadConfig } from "../config/config.js";

type ConfigShape = { arc?: { pretendProjectIds?: unknown } } | null | undefined;

/** The project ids a config names as pretend: strings only, trimmed, none for anything else. */
export function pretendProjectIdsOf(config: ConfigShape): ReadonlySet<string> {
  const raw = config?.arc?.pretendProjectIds;
  if (!Array.isArray(raw)) {
    return new Set();
  }
  return new Set(raw.flatMap((id) => (typeof id === "string" && id.trim() ? [id.trim()] : [])));
}

/** Whether this project shows a pretend arc, from the live config. */
export function isPretendProject(projectId: string, config: ConfigShape = loadConfig()): boolean {
  return pretendProjectIdsOf(config).has(projectId.trim());
}

/** The project ids a change would newly make pretend, sorted: those on the list after it and not before. */
export function newPretendIds(before: ConfigShape, after: ConfigShape): string[] {
  const was = pretendProjectIdsOf(before);
  return [...pretendProjectIdsOf(after)].filter((id) => !was.has(id)).toSorted();
}

/**
 * The ids a change would newly make pretend that no project holds: a typo, a project's name, or another case reads as
 * success otherwise and fences nothing. Ids already on the list are left alone.
 */
export function newPretendIdsNotHeld(
  before: ConfigShape,
  after: ConfigShape,
  held: (projectId: string) => boolean,
): string[] {
  return newPretendIds(before, after).filter((id) => !held(id));
}

/** Whether a path the boot sanitizer dropped is the `arc` section or one of its keys. */
export function isArcConfigPath(path: string): boolean {
  return path === "arc" || path.startsWith("arc.");
}

/**
 * Whether the pretend setting was dropped at boot (a malformed `arc` section in a hand-edited config, which the boot
 * sanitizer removes to keep the gateway up) and has not been set again since. The list is then empty and no project is
 * held as pretend, so a bare Live arc says so and opens nothing, rather than opening the real arc from a test project.
 */
export function pretendSettingNotSetUp(
  degraded: { entries: ReadonlyArray<{ code: string; detail?: readonly string[] }> },
  config: ConfigShape,
): boolean {
  const dropped = degraded.entries.some(
    (entry) => entry.code === "CONFIG_SANITIZED" && (entry.detail ?? []).some(isArcConfigPath),
  );
  return dropped && pretendProjectIdsOf(config).size === 0;
}
