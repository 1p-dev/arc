/**
 * Whether a filesystem can take what is about to be written to it, once the
 * bytes already promised to other work have been subtracted.
 *
 * THE POLICY WAS ONLY EVER WRITTEN DOWN. `assets/skill-data/hosting-storage-safety`
 * tells an AGENT to work the preflight out with `df` before it downloads
 * something, and `docs/files.md` says in so many words not to assume the disk
 * monitor already enforces it. Nothing in the runtime did: the monitor ALERTS
 * on pressure and the safeguard stops work at one per cent, and neither is
 * asked before a write. This is that policy as code, so a caller committing to
 * a large write asks one question and gets one answer.
 *
 * THE THREE MARGINS ARE THE SKILL'S, UNCHANGED. Projected free must exceed all
 * of: two gibibytes, one per cent of the filesystem's capacity, and a quarter
 * of this operation's own peak. The first keeps an absolute platform reserve,
 * the second scales with the volume and stays above the emergency safeguard's
 * entry point, and the third stops an operation consuming the last of what is
 * genuinely free. A second set of numbers here would be the A2A-specific
 * threshold `docs/files.md` forbids.
 *
 * RESERVATIONS, BECAUSE TWO TRANSFERS ASKING AT ONCE BOTH SEE THE SAME FREE
 * SPACE. `statfs` reports what is on disk NOW, and two admissions that each
 * measure before either writes will both pass and together overfill the volume.
 * So an admission RESERVES its peak against the filesystem, every later
 * admission subtracts what is outstanding, and the reservation is released on
 * completion, failure or cancellation. The reserve is taken in the same
 * synchronous step as the decision -- everything asynchronous happens before it
 * -- so two callers cannot interleave between deciding and reserving.
 *
 * BY FILESYSTEM, NOT BY PATH. A download whose temporary file and whose
 * destination are on one volume needs room for BOTH at once, and one whose
 * paths are on two volumes needs room on each. Demands are therefore grouped by
 * device id and their peaks added inside a group, which is the difference
 * between measuring twice and measuring what will happen.
 *
 * FAIL CLOSED, WHICH IS THE OPPOSITE OF THE SAMPLER IT USES.
 * `sampleDiskMounts` drops a target it cannot measure, because an unknown mount
 * must not read as a full one on a monitoring dashboard. Admission wants the
 * other direction: `docs/files.md` requires unreadable capacity to be a
 * refusal, so a demand whose filesystem did not come back in the sample refuses
 * here. The sampler is reused and its fail-open is inverted at this layer,
 * deliberately and in one place.
 *
 * IN PROCESS, AND A RESTART IS THE RECONCILIATION. A reservation covers bytes a
 * live transfer in THIS process is about to write. After a restart there are no
 * live transfers, so an empty table is the correct state rather than something
 * to rebuild; a durable reservation would outlive the work it stood for and
 * refuse a peer because of a crash.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import { sampleDiskMounts, type StatfsFn } from "./resource-disk.js";

/** The absolute platform reserve, whatever the volume's size. */
export const STORAGE_ADMISSION_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;
/** Kept above the emergency safeguard's one-per-cent entry point on big volumes. */
export const STORAGE_ADMISSION_CAPACITY_FRACTION = 0.01;
/** An operation may not consume the last of what is genuinely free. */
export const STORAGE_ADMISSION_PEAK_FRACTION = 0.25;

/** How far up a path the nearest existing directory is looked for. */
const PARENT_WALK_LIMIT = 64;

/**
 * One thing about to be written, and the most space it will take at once.
 *
 * PEAK, NOT FINAL. The skill is explicit: a download that is extracted, a
 * temporary copy that is published and then removed, and a build output all
 * exist at the same time for a while, and the number that matters is the
 * largest total on that filesystem rather than what is left at the end.
 */
export type StorageDemand = {
  /** Where it will be written. It need not exist; its nearest parent must. */
  path: string;
  /** The most additional bytes this demand will hold on that filesystem. */
  peakBytes: number;
  /**
   * What to call this demand in a refusal, when the path may not be said.
   *
   * A REFUSAL TRAVELS FURTHER THAN THE CALLER THINKS. This one becomes an A2A
   * transfer's `storage_refused` reason, which `docs/files.md` requires to reach
   * BOTH chats -- so a detail naming `/home/<someone>/...` crosses to another
   * instance, and that document forbids exactly that ("not private filesystem
   * paths or unrelated storage details"). Callers that handle a person's paths
   * pass a label; the path is never put in a detail either way.
   */
  label?: string;
};

/**
 * A RECHECK NEVER RESERVES, AND THE TYPE IS HOW THAT IS ENFORCED.
 *
 * `revalidate` used to be the admission path called a second time, which took a
 * SECOND reservation for the same bytes and handed back a reservation object the
 * caller had no reason to keep -- the downloader's progress tick reads `ok` and
 * drops it. Two gibibytes of phantom promise every two seconds is a transfer
 * refusing itself within minutes and a device reading as full until the process
 * restarts. The docstring on `revalidate` had said the right thing all along.
 *
 * So a recheck answers yes or no and hands back NOTHING to hold. There is no
 * reservation on this shape to leak, which is a stronger guarantee than a
 * comment telling the next caller not to.
 */
export type StorageRecheckResult =
  | { ok: true }
  | { ok: false; reason: StorageAdmissionRefusal; detail: string };

export type StorageAdmissionRefusal =
  /** A peak this evaluator cannot use: not a number, negative, or not an integer. */
  | "unknown_size"
  /** A destination whose filesystem could not be measured. Never read as room. */
  | "capacity_unreadable"
  /** Measured, and there is not enough once the margins and reservations are taken. */
  | "insufficient_space";

/**
 * A reservation held for as long as the work runs.
 *
 * `release` is handed back rather than looked up, so the only way to hold a
 * reservation is to be holding the function that frees it and a caller with a
 * `finally` cannot leak one.
 */
export type StorageReservation = {
  /** Give back what is still outstanding. Idempotent. */
  release: () => void;
  /**
   * Measure again, with this reservation's own bytes excluded.
   *
   * `docs/files.md` requires a recheck as work progresses, because another
   * process can consume space after an admission passed. Excluding this
   * reservation is what stops the recheck refusing the transfer that holds it,
   * and passing the CURRENT demands is what stops it refusing for bytes that
   * have already landed: those are in the filesystem's own measurement now, so
   * counting them as still-to-be-written would make the check strictly stricter
   * the longer a transfer ran.
   *
   * It does NOT move the reservation and it does not take another one. A
   * revalidation that shrank the held bytes would make the recheck a way of
   * quietly admitting more, and the reservation a caller is holding is the
   * promise other callers measure against. See `StorageRecheckResult`.
   */
  revalidate: (demands?: readonly StorageDemand[]) => Promise<StorageRecheckResult>;
};

export type StorageAdmissionResult =
  | { ok: true; reservation: StorageReservation }
  | { ok: false; reason: StorageAdmissionRefusal; detail: string };

type Group = { key: string; probePath: string; peakBytes: number; label: string };

/**
 * What a refusal calls a destination.
 *
 * The caller's label when it gave one, and otherwise the word "the
 * destination" -- never the path. See `StorageDemand.label`.
 */
function describe(demand: Pick<StorageDemand, "label">): string {
  return demand.label ?? "the destination";
}

/** Bytes promised on each filesystem and not yet written. Keyed by device. */
const outstandingByDevice = new Map<string, number>();

function addOutstanding(key: string, delta: number): void {
  const next = (outstandingByDevice.get(key) ?? 0) + delta;
  if (next > 0) {
    outstandingByDevice.set(key, next);
  } else {
    outstandingByDevice.delete(key);
  }
}

/** For a test, and for a log line. */
export function storageOutstandingBytes(deviceKey: string): number {
  return outstandingByDevice.get(deviceKey) ?? 0;
}

export function resetStorageAdmissionForTests(): void {
  outstandingByDevice.clear();
}

/**
 * The nearest ancestor of this path that exists.
 *
 * A destination file does not exist yet and its directory may not either, so
 * the filesystem a write will land on is the one its nearest existing parent
 * sits on. The walk is bounded because a path that keeps producing new parents
 * is a path this evaluator should not be following.
 */
async function nearestExistingDirectory(target: string): Promise<string | null> {
  let current = path.resolve(target);
  for (let step = 0; step < PARENT_WALK_LIMIT; step += 1) {
    try {
      await fsp.stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  }
  return null;
}

async function groupByFilesystem(
  demands: readonly StorageDemand[],
): Promise<{ ok: true; groups: Group[] } | { ok: false; reason: StorageAdmissionRefusal; detail: string }> {
  const groups = new Map<string, Group>();
  for (const demand of demands) {
    if (!Number.isSafeInteger(demand.peakBytes) || demand.peakBytes < 0) {
      return { ok: false, reason: "unknown_size", detail: `${describe(demand)} declared no usable size` };
    }
    const directory = await nearestExistingDirectory(demand.path);
    if (!directory) {
      return { ok: false, reason: "capacity_unreadable", detail: `${describe(demand)} has no existing parent` };
    }
    let key: string;
    try {
      const stat = await fsp.stat(directory);
      // A platform that cannot report a device id groups by directory instead,
      // which over-counts when two directories share a volume. Over-counting
      // refuses work that would have fitted; under-counting overfills a disk.
      key = stat.dev ? String(stat.dev) : directory;
    } catch {
      return { ok: false, reason: "capacity_unreadable", detail: `${describe(demand)} could not be measured` };
    }
    const existing = groups.get(key);
    if (existing) {
      existing.peakBytes += demand.peakBytes;
    } else {
      groups.set(key, { key, probePath: directory, peakBytes: demand.peakBytes, label: describe(demand) });
    }
  }
  return { ok: true, groups: Array.from(groups.values()) };
}

function requiredMargin(totalBytes: number, peakBytes: number): number {
  return Math.max(
    STORAGE_ADMISSION_RESERVE_BYTES,
    totalBytes * STORAGE_ADMISSION_CAPACITY_FRACTION,
    peakBytes * STORAGE_ADMISSION_PEAK_FRACTION,
  );
}

/** What one filesystem would have to take, once a decision has been made. */
type Decision = { key: string; peakBytes: number };

/**
 * Ask whether these writes fit. RESERVES NOTHING.
 *
 * `excludeReserved` is what a recheck passes: the bytes this caller already
 * holds, which must not be counted against it a second time.
 *
 * The reserving happens in `admit`, which is the only caller that may. Keeping
 * the two apart is what makes a recheck unable to promise anything: the code
 * that writes to `outstandingByDevice` is not on the recheck's path at all.
 */
async function decide(
  demands: readonly StorageDemand[],
  statfs: StatfsFn | undefined,
  excludeReserved: ReadonlyMap<string, number>,
): Promise<{ ok: true; decisions: Decision[] } | { ok: false; reason: StorageAdmissionRefusal; detail: string }> {
  if (demands.length === 0) {
    return { ok: false, reason: "unknown_size", detail: "no destination was named" };
  }
  const grouped = await groupByFilesystem(demands);
  if (!grouped.ok) {
    return grouped;
  }
  const samples = await sampleDiskMounts(
    grouped.groups.map((group) => ({ path: group.probePath, label: group.key })),
    statfs,
  );
  const byLabel = new Map(samples.map((sample) => [sample.label, sample] as const));

  // EVERYTHING ASYNCHRONOUS IS DONE. What follows decides, and `admit` reserves
  // on the same synchronous step, which is what makes two concurrent admissions
  // see each other rather than both measuring the same free space.
  const decisions: Decision[] = [];
  for (const group of grouped.groups) {
    const sample = byLabel.get(group.key);
    if (!sample) {
      // The sampler drops what it cannot measure. Here that is a refusal.
      return {
        ok: false,
        reason: "capacity_unreadable",
        detail: `the filesystem holding ${group.label} could not be measured`,
      };
    }
    const held = (outstandingByDevice.get(group.key) ?? 0) - (excludeReserved.get(group.key) ?? 0);
    const projected = sample.freeBytes - Math.max(held, 0) - group.peakBytes;
    const margin = requiredMargin(sample.totalBytes, group.peakBytes);
    if (!(projected > margin)) {
      return {
        ok: false,
        reason: "insufficient_space",
        detail:
          `${group.peakBytes} bytes needed for ${group.label}; ` +
          `${sample.freeBytes} free, ${Math.max(held, 0)} already promised, ` +
          `${Math.round(margin)} must stay free`,
      };
    }
    decisions.push({ key: group.key, peakBytes: group.peakBytes });
  }
  return { ok: true, decisions };
}

/** Decide, and on a yes take the reservation in the same synchronous step. */
async function admit(
  demands: readonly StorageDemand[],
  statfs: StatfsFn | undefined,
): Promise<StorageAdmissionResult> {
  const decided = await decide(demands, statfs, new Map());
  if (!decided.ok) {
    return decided;
  }

  const reserved = new Map<string, number>();
  for (const decision of decided.decisions) {
    addOutstanding(decision.key, decision.peakBytes);
    reserved.set(decision.key, (reserved.get(decision.key) ?? 0) + decision.peakBytes);
  }

  let releasedAll = false;
  const release = (): void => {
    if (releasedAll) {
      return;
    }
    releasedAll = true;
    for (const [key, bytes] of reserved) {
      addOutstanding(key, -bytes);
    }
    reserved.clear();
  };
  return {
    ok: true,
    reservation: {
      release,
      revalidate: async (current?: readonly StorageDemand[]): Promise<StorageRecheckResult> => {
        const again = await decide(current ?? demands, statfs, releasedAll ? new Map() : new Map(reserved));
        return again.ok ? { ok: true } : again;
      },
    },
  };
}

/**
 * Admit a set of writes, or say why not.
 *
 * On success the caller holds a reservation and MUST release it -- on success,
 * on failure and on cancellation alike. Nothing reclaims one on a timer,
 * deliberately: a reservation that expired under a live transfer would let a
 * second one over-admit exactly when the first is about to write.
 */
export async function reserveStorage(params: {
  demands: readonly StorageDemand[];
  /** A seam for a test. Production measures the real filesystem. */
  statfs?: StatfsFn;
}): Promise<StorageAdmissionResult> {
  return await admit(params.demands, params.statfs);
}
