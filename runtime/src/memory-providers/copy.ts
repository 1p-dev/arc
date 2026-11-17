/**
 * Migrating a memory space to another provider by copying its files (section
 * 07, "Migrating a space to Fold"; decision 13: a migration only copies, and
 * what happens to the files after is the receiving provider's). Generic over
 * providers: the space's own provider reads it out (`copyOut`), the account's
 * provider takes the files in (`copyIn`), and nothing here names either.
 *
 * Every file goes through the secret mask on the way out. A copy that stops
 * is picked up where it stopped: a file already there with the same SHA-256 is
 * counted as skipped, not sent again. At the end the files sent and received
 * are compared. The new space is connected here with the migration's yes, since
 * the card was the yes for it (decision 15). The original is never changed.
 *
 * A live copy's progress is kept here, and written to 1p.db as it goes
 * (`copy-store.ts`): after a restart the copy reads as interrupted, and
 * starting it again with the space it was filling (`resumeTarget`, which the
 * page's plan and the tool's card offer) picks up where it stopped. A start
 * takes the target it is given and decides nothing itself, so a copy runs into
 * exactly the space the dialog or the card named. A target that another
 * source or account already reaches here is refused before a file goes, since
 * the copy's last step, connecting it, would be refused after all of them.
 *
 * A copy started on a card names its chat (`reportTo`), which is told how it
 * ended, and after a restart that it was interrupted (`copy-report.ts`).
 */

import { createHash, randomUUID } from "node:crypto";
import { FoldSourcesError } from "../knowledge/fold-sources/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { accountAccess } from "./accounts/open.js";
import type { StoredMemoryAccount } from "./accounts/store.js";
import { copyTargetRefusal } from "./accounts/twins.js";
import { reportCopy } from "./copy-report.js";
import {
  clearCopyReport,
  type CopyRecord,
  listRunningCopyRecords,
  readCopyRecord,
  saveCopyRecord,
} from "./copy-store.js";
import { addableProvider, instanceSpaceProvider } from "./registry.js";
import type { AddableProvider, CopyFile, CopyInPart, CopyOutPart } from "./types.js";

export type CopyPlan = {
  /** The Memory Space copied, by slug, and its name. */
  space: string;
  title: string;
  purpose: string;
  /** What leaves the instance: the files that go, and their size in bytes. */
  files: number;
  bytes: number;
  /** What stays behind, with why. */
  left: Array<{ path: string; why: string }>;
  writes: CopyFile[];
  guidance: { overview?: string; saving?: string };
};

/**
 * A copy as it stands. `target` is the space at the provider the files go to,
 * `skipped` the files already there that a copy picking up did not send again,
 * `received` the files the provider holds with the same bytes (counted after
 * the copy), and `sourceId` the connected memory made for the new space.
 * `interrupted`: a restart cut it off; starting it again picks up where it stopped.
 */
export type CopyProgress = Omit<CopyRecord, "state"> & { state: CopyRecord["state"] | "interrupted" };

const log = createSubsystemLogger("memory-copy");

/** The copies run in this process, by the space's slug, and each one's run to its last save. On `globalThis`: the
 *  plugin loader may evaluate this module twice, and a second copy of these maps would read a running copy as cut off. */
const { live, finishing } = resolveGlobalSingleton(Symbol.for("player-one.memory-copy.live"), () => ({
  live: new Map<string, CopyProgress>(),
  finishing: new Map<string, Promise<void>>(),
}));

/** Written every this many files, so an interrupted copy's counts are close to where it stopped. */
const SAVE_EVERY = 25;

/** The latest copy of a space, by its slug: the live one, else what 1p.db kept of the last. */
export function latestCopyOf(space: string): CopyProgress | undefined {
  const running = live.get(space);
  if (running) {
    return running;
  }
  const kept = readCopyRecord(space);
  if (!kept) {
    return undefined;
  }
  // Kept as running, and no copy of it runs here: the instance restarted while it ran.
  return kept.state === "running" ? { ...kept, state: "interrupted" } : kept;
}

/** The space a new copy picks up in by default: the one the space's last copy to the same account was
 *  filling, when that copy did not finish. The plan and the card offer it; a new space stays a choice. */
export function resumeTarget(space: string, account: string): string | undefined {
  const last = latestCopyOf(space);
  return last && last.account === account && (last.state === "interrupted" || last.state === "failed")
    ? last.target
    : undefined;
}

function save(progress: CopyProgress): Promise<void> {
  return saveCopyRecord({ ...progress, state: progress.state === "interrupted" ? "running" : progress.state });
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parts(account: StoredMemoryAccount): { out: CopyOutPart; into: CopyInPart; provider: AddableProvider } {
  const out = instanceSpaceProvider().copyOut;
  const provider = addableProvider(account.provider);
  if (!out || !provider?.copyIn) {
    throw new FoldSourcesError(
      "copy_not_offered",
      `${provider?.name ?? "That provider"} does not take a copy of a memory space.`,
    );
  }
  return { out, into: provider.copyIn, provider };
}

/** The stored secrets' values, masked in every copied file, as tool results are. */
async function maskSecrets(files: readonly CopyFile[]): Promise<CopyFile[]> {
  const [{ maskableSecrets }, { scrubExactValues }, { MASKED_VALUE }] = await Promise.all([
    import("../agents/tool-result-mask/secrets.js"),
    import("../vault/exact-scrub.js"),
    import("../browser/secret-fields.js"),
  ]);
  // The first ask may answer from the environment while the Vault's list builds; the second waits for it.
  await maskableSecrets();
  const values = (await maskableSecrets()).map((secret) => secret.value);
  if (values.length === 0) {
    return [...files];
  }
  return files.map((file) => ({ ...file, text: scrubExactValues(file.text, values, MASKED_VALUE).text }));
}

/** What a copy would send, before anything leaves: the card's numbers. */
export async function planCopy(space: string, account: StoredMemoryAccount): Promise<CopyPlan> {
  const { out, into } = parts(account);
  const read = await out.read(space);
  const masked = await maskSecrets(read.files);
  const about = out.describe(masked, space);
  const planned = into.plan(masked);
  return {
    space,
    title: about.title,
    purpose: about.purpose,
    files: planned.writes.length,
    bytes: planned.writes.reduce((sum, file) => sum + Buffer.byteLength(file.text, "utf8"), 0),
    left: [...read.left, ...planned.left],
    writes: planned.writes,
    guidance: planned.guidance,
  };
}

export type RunCopyInput = {
  space: string;
  account: StoredMemoryAccount;
  /** A space at the provider the operator named; a new one is made when absent. */
  target?: string;
  projects: string[];
  everyProject: boolean;
  /** The chat whose card started it, told how it ends. */
  reportTo?: string;
};

/** Starts a copy into `target`, or a new space without one, and answers once it is kept, with its
 *  progress, which the copy keeps up to date. A target something else reaches here is refused first. */
export async function startCopy(
  input: RunCopyInput,
  run: (input: RunCopyInput, progress: CopyProgress) => Promise<void> = runCopy,
): Promise<CopyProgress> {
  const previous = live.get(input.space);
  if (previous?.state === "running") {
    throw new FoldSourcesError(
      "copy_already_running",
      `A copy of ${input.space} is already running; its status follows it.`,
    );
  }
  if (input.target) {
    const refusal = copyTargetRefusal(input.account.provider, input.account.id, input.target);
    if (refusal) {
      throw refusal;
    }
  }
  const progress: CopyProgress = {
    id: randomUUID(),
    space: input.space,
    account: input.account.id,
    state: "running",
    ...(input.target ? { target: input.target } : {}),
    sent: 0,
    skipped: 0,
    received: 0,
    total: 0,
    refused: [],
    left: [],
    startedAt: Date.now(),
    ...(input.reportTo ? { reportTo: input.reportTo } : {}),
  };
  // Claimed before the first wait, so a second start of the space is refused above.
  live.set(input.space, progress);
  try {
    // The last copy's final save lands first, so it never overwrites this one's row.
    await finishing.get(input.space);
    await save(progress);
  } catch (error) {
    if (previous) {
      live.set(input.space, previous);
    } else {
      live.delete(input.space);
    }
    throw error;
  }
  const done = run(input, progress)
    .catch((error: unknown) => {
      progress.state = "failed";
      progress.error = error instanceof Error ? error.message : String(error);
    })
    .then(() => save(progress))
    .catch((error: unknown) => saveFailed(error))
    // After its last save, so the chat told reads the same ending from copy_status.
    .then(() => reportCopy(progress))
    // Nothing awaits this chain but the next start of the space: it never rejects.
    .catch((error: unknown) => log.warn(`evt=memory_copy_end_failed copy=${progress.id} error=${String(error)}`));
  finishing.set(input.space, done);
  return progress;
}

/** Once after boot: each copy the restart cut off tells the chat that started it, unless it was started again
 *  since, and is then told no more, so a later boot does not say it again. */
export async function reportInterruptedCopies(): Promise<void> {
  for (const kept of listRunningCopyRecords()) {
    const latest = latestCopyOf(kept.space);
    if (latest?.state === "interrupted" && latest.id === kept.id && latest.reportTo) {
      await reportCopy(latest);
      // Only that copy's row: a copy of the space started meanwhile keeps its own chat.
      await clearCopyReport(kept.space, kept.id).catch(saveFailed);
    }
  }
}

function saveFailed(error: unknown): void {
  log.warn(`evt=memory_copy_save_failed ${error instanceof Error ? error.message : String(error)}`);
}

export async function runCopy(input: RunCopyInput, progress: CopyProgress): Promise<void> {
  const { into } = parts(input.account);
  const access = accountAccess(input.account.id, input.account);
  const plan = await planCopy(input.space, input.account);
  progress.total = plan.files;
  progress.left = plan.left;
  const target =
    input.target ?? (await into.make(access, { title: plan.title, purpose: plan.purpose, ...plan.guidance }));
  progress.target = target;
  // Kept before a file goes, so a restart from here on picks up in this space.
  await save(progress);
  const there = await into.present(access, target);
  let since = 0;
  for (const file of plan.writes) {
    if (there.get(file.path) === sha256(file.text)) {
      progress.skipped += 1;
      continue;
    }
    const written = await into.write(access, target, file);
    if ("refused" in written) {
      progress.refused.push({ path: file.path, why: written.refused });
    } else {
      progress.sent += 1;
    }
    since += 1;
    if (since >= SAVE_EVERY) {
      since = 0;
      // Only the counts: a busy database does not stop the copy, and the end writes them again.
      await save(progress).catch(saveFailed);
    }
  }
  const after = await into.present(access, target);
  progress.received = plan.writes.filter((file) => after.get(file.path) === sha256(file.text)).length;
  const { connectMigratedSpace } = await import("./accounts/memories.js");
  progress.sourceId = await connectMigratedSpace({
    account: input.account,
    space: target,
    title: plan.title,
    projects: input.projects,
    everyProject: input.everyProject,
  });
  progress.state = "done";
}
