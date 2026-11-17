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
 */

import { createHash, randomUUID } from "node:crypto";
import { FoldSourcesError } from "../knowledge/fold-sources/types.js";
import { accountAccess } from "./accounts/open.js";
import type { StoredMemoryAccount } from "./accounts/store.js";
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

export type CopyProgress = {
  id: string;
  space: string;
  account: string;
  state: "running" | "done" | "failed";
  /** The space at the provider the files go to. */
  target?: string;
  sent: number;
  /** Files the provider holds with the same bytes, counted after the copy. */
  received: number;
  total: number;
  refused: Array<{ path: string; why: string }>;
  left: Array<{ path: string; why: string }>;
  /** The connected memory made for the new space. */
  sourceId?: string;
  error?: string;
};

const copies = new Map<string, CopyProgress>();

export function copyProgress(id: string): CopyProgress | undefined {
  return copies.get(id);
}

/** The latest copy of a space, by its slug. */
export function latestCopyOf(space: string): CopyProgress | undefined {
  return [...copies.values()].filter((copy) => copy.space === space).at(-1);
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

/** Starts a copy and answers at once with its progress, which the copy keeps up to date. */
export function startCopy(
  input: RunCopyInput,
  run: (input: RunCopyInput, progress: CopyProgress) => Promise<void> = runCopy,
) {
  const running = latestCopyOf(input.space);
  if (running?.state === "running") {
    throw new FoldSourcesError(
      "copy_already_running",
      `A copy of ${input.space} is already running. Follow it with memory_accounts action=copy_status.`,
    );
  }
  const progress: CopyProgress = {
    id: randomUUID(),
    space: input.space,
    account: input.account.id,
    state: "running",
    sent: 0,
    received: 0,
    total: 0,
    refused: [],
    left: [],
  };
  copies.set(progress.id, progress);
  void run(input, progress).catch((error: unknown) => {
    progress.state = "failed";
    progress.error = error instanceof Error ? error.message : String(error);
  });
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
  const there = await into.present(access, target);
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
