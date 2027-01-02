/**
 * `save_memory({})`'s answer, written out from the route (`memory-save/route.ts`).
 *
 * Whatever holds for many locations is said once: how to save, for each
 * system, with every repository under one entry; and when to use a location, as
 * the heading its run of locations stands under. A location then carries only
 * what is its own: its name, what it holds, and where it differs. An instance
 * with fifty spaces answers in a page or two, and the agent still picks and
 * writes with no second call.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import {
  newMemorySpaceWriteContract,
  repairedMemorySpaceWriteContract,
} from "../../knowledge/memory-system-scaffold.js";
import type { MemorySystemRow } from "../../knowledge/memory-systems.js";
import { INSTANCE_SAVE_SYSTEM } from "../../memory-providers/fold-community/index.js";
import { STANDARD_NOTE_PATH } from "../../memory-providers/fold-community/note-path.js";
import { PUBLIC_NOTE } from "../../memory-providers/fold-community/save-how.js";
import type {
  MemoryWorkspaceResolution,
  MemoryWorkspaceTarget,
} from "../../memory-providers/fold-community/save-target.js";
import type { SaveLocation, SaveRoute, SaveSystem } from "../../memory-save/types.js";
import { descriptionBesideSteps } from "../../memory-space-registry/describe.js";
import {
  isRepositorySaveSystem,
  REPOSITORY_MEMORY_NOTE,
  REPOSITORY_SAVE_ENTRY,
} from "../../memory-space-registry/repository-save.js";
import { titleBeside } from "../../memory-space-registry/space-label.js";

/** Said on a location whose WRITE.md has rules of its own; the instance's save entry says what to do then. */
const OWN_WRITING_RULES = "Own writing rules.";

/** The route as `save_memory({})` answers it. */
export function renderSaveRoute(route: SaveRoute, resolved: readonly MemoryWorkspaceResolution[]): string {
  const systemOf = new Map(route.systems.map((system) => [system.id, system] as const));
  const resolvedOf = new Map(resolved.map((entry) => [entry.row.slug, entry] as const));
  const lines = [
    "# Where to save",
    "",
    "## Memory systems in use",
    "",
    ...systemEntries(route.systems).map(systemLine),
  ];
  if (route.systems.some(isRepositorySaveSystem)) {
    lines.push("", "## Repository memory", "", REPOSITORY_MEMORY_NOTE);
  }
  lines.push("", "## Memory locations, most specific first");
  let when: string | undefined;
  route.locations.forEach((location, index) => {
    if (location.when !== when) {
      when = location.when;
      lines.push("", `### ${when}`, "");
    }
    lines.push(`${index + 1}. ${locationName(location)} (${locationTags(location, systemOf).join(", ")})`);
    lines.push(...descriptionLines(location), ...ownSaveLines(resolvedOf.get(location.space)));
  });
  lines.push(
    "",
    "Pick the location that fits what you are saving, and save there as its system says. The order is advice: a project's facts go to its own memory before yours.",
  );
  if (route.locations.some((location) => location.audience === "public")) {
    lines.push("", PUBLIC_NOTE);
  }
  return lines.join("\n");
}

/** Each system once, in route order, the repositories as the one entry they share. */
function systemEntries(systems: readonly SaveSystem[]): SaveSystem[] {
  const entries = systems.map((system) => (isRepositorySaveSystem(system) ? REPOSITORY_SAVE_ENTRY : system));
  return [...new Set(entries)];
}

function systemLine(system: SaveSystem): string {
  return `- **${system.id}**: ${system.name}${system.outside ? ", outside this instance" : ""}. ${system.how}`;
}

/**
 * A location as the list names it, its title beside its name (a ref alone
 * tells no space from another). One of the instance's
 * own goes by its slug, which its save takes, and its ref; a connected memory
 * by its ref alone, since its source id is internal and says nothing.
 */
function locationName(location: SaveLocation): string {
  const own = location.system === INSTANCE_SAVE_SYSTEM.id;
  const name = own || !location.ref ? location.space : location.ref;
  const names = `\`${name}\`${own && location.ref ? ` ${location.ref}` : ""}`;
  const title = titleBeside(location.title, location.space, location.ref);
  return title ? `${title}: ${names}` : names;
}

function locationTags(location: SaveLocation, systemOf: ReadonlyMap<string, SaveSystem>): string[] {
  const repository = systemOf.get(location.system)?.repository;
  return [
    repository
      ? `system: ${REPOSITORY_SAVE_ENTRY.id}, ${repository.name}, push to ${repository.pushTo}`
      : `system: ${location.system}`,
    ...(location.audience === "public" ? ["public ⚠️"] : []),
  ];
}

/** A provider's description is one line, quoted as its own; the instance's own spaces' summaries keep their lines. */
function descriptionLines(location: SaveLocation): string[] {
  const described =
    location.descriptionBy === "provider"
      ? [descriptionBesideSteps(location.description, true)]
      : location.description.split(/\r?\n/);
  return described.flatMap((line) => (line.trim() ? [`   ${line.trim()}`] : []));
}

/**
 * Where saving to one of the instance's own spaces differs from what its system
 * says: it cannot take a save now, its inbox is not at the standard path, or its
 * WRITE.md has rules of its own. Nothing for the rest, or for a connected memory.
 */
function ownSaveLines(entry: MemoryWorkspaceResolution | undefined): string[] {
  if (entry?.error) {
    return [`   Not available now: ${entry.error.message}`];
  }
  if (!entry?.target) {
    return [];
  }
  return [
    ...(entry.target.pathTemplate === STANDARD_NOTE_PATH ? [] : [`   Path: \`${entry.target.pathTemplate}\``]),
    ...(hasStandardWriteContract(entry.row, entry.target) ? [] : [`   ${OWN_WRITING_RULES}`]),
  ];
}

/** Whether a space's WRITE.md is the standard one a new or repaired space starts with, which adds nothing to its target. */
function hasStandardWriteContract(row: MemorySystemRow, target: MemoryWorkspaceTarget): boolean {
  let written: string;
  try {
    written = readFileSync(path.join(row.system_root, "WRITE.md"), "utf8")
      .replace(/^\uFEFF/, "")
      .trim();
  } catch {
    // A missing WRITE.md has its fallback guidance in the full guide.
    return false;
  }
  const standard = [
    newMemorySpaceWriteContract(),
    repairedMemorySpaceWriteContract({ inboxPath: target.inboxPath, libraryPath: target.libraryPath }),
  ].map((text) => text.trim());
  return standard.includes(written);
}
