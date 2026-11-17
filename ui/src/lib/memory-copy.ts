/**
 * What the Copy action's dialog says about copying a Memory Space to a memory account (memory-space-providers,
 * section 07, "Migrating a space to Fold"; section 09): what leaves, what a provider counts, how far a copy has got
 * and what its ending means. The facts are the runtime's (`memory_accounts.copy_plan`, `copy_status`); the words
 * are here, and the provider is only ever named by the `to` and `providerName` the runtime gives, never by an id.
 */

import type { AccountSpace, CopyPlan, CopyProgress, CopyTarget, MemorySpaceLevel } from "@/gateway/memoryAccountsApi";
import { formatDecimalBytes } from "@/lib/bytes";
import { MEMORY_SPACE_LEVELS, MEMORY_SPACE_LEVEL_LABELS } from "@/lib/memory-space-level";

/** "1 file", "12 files". */
export function filesCount(count: number): string {
  return count === 1 ? "1 file" : `${count.toLocaleString()} files`;
}

function list(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * What each thing a provider counts is called. The ids and the words are the runtime's card (`METER_WORDS` in
 * `runtime/src/memory-providers/accounts/requests.ts`, pinned by `memory-copy.parity.test.ts`); a meter this build has
 * no word for is shown as the provider gave it.
 */
export const COPY_METER_WORDS: Readonly<Record<string, string>> = {
  search: "searches",
  read: "reads",
  save: "saves",
  index: "indexing",
  sleep: "sleep",
  storage: "storage",
};

/** What the provider counts for a copy, in quantities and its own units, never money; null when it counts nothing. */
export function copyCountsLine(to: string, meters: readonly string[], files: number): string | null {
  if (meters.length === 0) return null;
  const word = (meter: string) => COPY_METER_WORDS[meter] ?? meter;
  const afterwards = meters.filter((meter) => meter !== "index").map(word);
  if (meters.includes("index")) {
    return afterwards.length > 0
      ? `${to} counts the indexing of ${filesCount(files)} now, and ${list(afterwards)} afterwards, in its own units.`
      : `${to} counts the indexing of ${filesCount(files)}, in its own units.`;
  }
  return `${to} counts ${list(afterwards)} on its bill, in its own units.`;
}

/** What leaves the instance, in one line. */
export function copyLeavesLine(plan: Pick<CopyPlan, "files" | "bytes">): string {
  return `${filesCount(plan.files)}, ${formatDecimalBytes(plan.bytes)}, leave this instance. Stored secrets are masked in each one, and the original stays as it is.`;
}

/** Why a space cannot take a copy: adding files needs Contributor or above, as saving does. */
export function copyIntoReason(level: MemorySpaceLevel | undefined): string | null {
  if (level && MEMORY_SPACE_LEVELS.indexOf(level) < MEMORY_SPACE_LEVELS.indexOf("contribute")) {
    return `You hold the ${MEMORY_SPACE_LEVEL_LABELS[level]} level on it, and adding files needs Contributor or above.`;
  }
  return null;
}

/**
 * What stands in the way of copying into one of the account's spaces, and what to know before choosing it. Another
 * source or account that reaches the space is refused when the copy connects the space, after every file has gone,
 * so it is refused here with the runtime's own sentence. A space already connected from this account is allowed,
 * and the copy sets where it is used to the projects chosen, which the note says.
 */
export function copyIntoNotes(
  space: Pick<AccountSpace, "level" | "connectedHere">,
  account: string,
): { reason: string | null; note: string | null } {
  const twins = space.connectedHere ?? [];
  const other = twins.find((twin) => twin.account?.id !== account);
  const own = twins.find((twin) => twin.account?.id === account);
  return {
    reason: copyIntoReason(space.level) ?? other?.refusal ?? null,
    note: !other && own ? `Already connected here as ${own.name}. The copy sets where it is used to the projects chosen under Used in.` : null,
  };
}

/** Where Start sends the files: `resume` and `existing` pass the space the plan named, a new space passes none. */
export type CopyChoice = "new" | "resume" | "existing";

export function copyTargetFor(choice: CopyChoice, plan: { target: CopyTarget }, existing: string): string | undefined {
  if (choice === "resume") return plan.target.kind === "resume" ? plan.target.space : undefined;
  if (choice === "existing") return existing || undefined;
  return undefined;
}

/** The choice a plan opens on: the space a copy that did not finish was filling, else a new one. */
export function copyChoiceOf(plan: { target: CopyTarget }): CopyChoice {
  return plan.target.kind === "resume" ? "resume" : plan.target.kind === "existing" ? "existing" : "new";
}

/** The projects the new space is used in by default: the original's, keeping only those that exist. */
export function copyDefaultProjects(original: readonly string[] | null, known: ReadonlyArray<{ id: string }>): string[] {
  const ids = new Set(known.map((project) => project.id));
  return (original ?? []).filter((id) => ids.has(id));
}

/** How far a running copy has got, 0 to 100: the files sent and the files the provider refused, of the files to send. 0 until the runtime has counted them. */
export function copyPercent(copy: Pick<CopyProgress, "sent" | "total"> & { refused?: readonly unknown[] }): number {
  return copy.total > 0 ? Math.min(100, Math.round(((copy.sent + (copy.refused?.length ?? 0)) / copy.total) * 100)) : 0;
}

/** A copy that is done but whose files did not all arrive: the provider holds fewer than it was sent. */
export function copyPartial(copy: Pick<CopyProgress, "state" | "received" | "total">): boolean {
  return copy.state === "done" && copy.received < copy.total;
}

export function copyStartLabel(choice: CopyChoice, plan: Pick<CopyPlan, "files" | "to">): string {
  return choice === "resume" ? `Pick up the copy to ${plan.to}` : `Copy ${filesCount(plan.files)} to ${plan.to}`;
}

export function copyTitle(copy: Pick<CopyProgress, "state" | "received" | "total">, name: string, to: string): string {
  switch (copy.state) {
    case "running":
      return `Copying ${name} to ${to}`;
    case "done":
      return copyPartial({ ...copy, state: "done" }) ? `${name} is copied to ${to}, with some files missing` : `${name} is copied to ${to}`;
    case "failed":
      return `Copying ${name} to ${to} stopped`;
    case "interrupted":
      return `Copying ${name} to ${to} was interrupted`;
  }
}

/** The line under a copy's title: what it has done so far, or how it ended. */
export function copyStatusLine(copy: CopyProgress, to: string): string {
  switch (copy.state) {
    case "running":
      if (copy.total === 0) return "Getting the files ready.";
      return `${copy.sent.toLocaleString()} of ${filesCount(copy.total)} sent to ${to}${copy.refused.length > 0 ? `, ${copy.refused.length.toLocaleString()} refused` : ""}.`;
    case "done":
      if (copy.total === 0) return "There were no files to send.";
      return copy.received >= copy.total
        ? `All ${filesCount(copy.total)} are at ${to}, with the same bytes.`
        : `${to} holds ${copy.received.toLocaleString()} of ${filesCount(copy.total)} with the same bytes.`;
    case "failed":
      return copy.total > 0 ? `${copy.sent.toLocaleString()} of ${filesCount(copy.total)} were sent before it stopped.` : "It stopped before any file was sent.";
    case "interrupted":
      return "Interrupted. Start again to pick up where it stopped.";
  }
}

/** A line saying files already at the provider are not sent twice, for a copy that picks up. */
export const COPY_RESUME_NOTE = "Files already there are not sent twice.";
