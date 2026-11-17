/**
 * Migrating a memory space to another provider by copying its files (section
 * 07, "Migrating a space to Fold"; decision 13: a migration only copies, and
 * what happens to the files after is the receiving provider's). Generic over
 * providers: the space's own provider reads it out (`copyOut`), the account's
 * provider takes the files in (`copyIn`), and nothing here names either.
 *
 * Every file goes through the secret mask on the way out. A copy that stops
 * is picked up where it stopped: a file already there with the same SHA-256 is
 * counted, not sent again. At the end the files sent and received are
 * compared. The new space is connected here with the migration's yes, since
 * the card was the yes for it (decision 15). The original is never changed.
 *
 * A live copy's progress is kept here, and written to 1p.db as it goes
 * (`copy-store.ts`): after a restart the copy reads as interrupted, and
 * starting it again fills the same space at the provider, so it picks up
 * where it stopped.
 */

import { createHash, randomUUID } from "node:crypto";
import { FoldSourcesError } from "../knowledge/fold-sources/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { accountAccess } from "./accounts/open.js";
import type { StoredMemoryAccount } from "./accounts/store.js";
import { type CopyRecord, readCopyRecord, saveCopyRecord } from "./copy-store.js";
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
 * `received` the files the provider holds with the same bytes (counted after
 * the copy), and `sourceId` the connected memory made for the new space.
 * `interrupted`: a restart cut it off; starting it again picks up where it stopped.
 */
export type CopyProgress = Omit<CopyRecord, "state"> & { state: CopyRecord["state"] | "interrupted" };

const log = createSubsystemLogger("memory-copy");

/** The copies running in this process, by the space's slug. */
const live = new Map<string, CopyProgress>();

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

/** The space at the provider a copy started without one fills: the one the space's last copy to the
 *  same account was filling, when that copy did not finish, so starting again picks up where it stopped. */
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
};

/** Starts a copy and answers once it is kept, with its progress, which the copy keeps up to date.
 *  Without a target, a copy that did not finish is picked up in the space it was filling. */
export async function startCopy(
  input: RunCopyInput,
  run: (input: RunCopyInput, progress: CopyProgress) => Promise<void> = runCopy,
): Promise<CopyProgress> {
  if (live.get(input.space)?.state === "running") {
    throw new FoldSourcesError("copy_already_running", `A copy of ${input.space} is already running.`);
  }
  const target = input.target ?? resumeTarget(input.space, input.account.id);
  const progress: CopyProgress = {
    id: randomUUID(),
    space: input.space,
    account: input.account.id,
    state: "running",
    ...(target ? { target } : {}),
    sent: 0,
    received: 0,
    total: 0,
    refused: [],
    left: [],
    startedAt: Date.now(),
  };
  live.set(input.space, progress);
  try {
    await save(progress);
  } catch (error) {
    live.delete(input.space);
    throw error;
  }
  void run({ ...input, ...(target ? { target } : {}) }, progress)
    .catch((error: unknown) => {
      progress.state = "failed";
      progress.error = error instanceof Error ? error.message : String(error);
    })
    .then(() => save(progress))
    .catch((error: unknown) =>
      log.warn(`evt=memory_copy_save_failed ${error instanceof Error ? error.message : String(error)}`),
    );
  return progress;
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
      await save(progress);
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
