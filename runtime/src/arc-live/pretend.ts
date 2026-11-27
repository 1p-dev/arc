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
