/**
 * A copy started on a card reports back into the chat that asked
 * (memory-space-providers, section 07, "Migrating a space to Fold"): when it
 * ends, done or failed, and once after a restart cut it off. The report is a
 * typed `memory-copy` turn that the agent answers in the operator's own
 * words: what arrived, what the provider refused and why, and what to offer
 * next. A copy the operator started from a page has no chat and reports
 * nothing.
 *
 * The copy holds the delivery as a function the gateway installs at boot
 * (`installCopyReports`), rather than importing the session stack, so the
 * memory providers add nothing to the module graph of what imports them.
 */

import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SystemEntryType } from "../sessions/system-entry.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readStoredMemoryAccount } from "./accounts/store.js";
import type { CopyProgress } from "./copy.js";
import { addableProvider } from "./registry.js";

export const MEMORY_COPY_ENTRY_TYPE = "memory-copy" satisfies SystemEntryType;

/** How long after boot a copy the restart cut off is reported: once the chats can take a turn. */
export const COPY_INTERRUPTED_REPORT_DELAY_MS = 30_000;

export type CopyReportDeliver = (params: DeliverSessionInputParams) => Promise<unknown>;

/** On `globalThis`: the plugin loader may evaluate this module twice, and both must use the one delivery. */
const seam = resolveGlobalSingleton<{ deliver?: CopyReportDeliver }>(
  Symbol.for("player-one.memory-copy.report"),
  () => ({}),
);

const log = createSubsystemLogger("memory-copy");

/** The gateway's delivery into a chat; nothing installed (a test, a CLI) reports nothing. */
export function installCopyReports(deliver: CopyReportDeliver | undefined): void {
  seam.deliver = deliver;
}

function files(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

/** The refused files named in a report; the rest are counted, and copy_status lists them all. */
const REFUSED_NAMED = 10;

function counts(copy: CopyProgress): string {
  const skipped = copy.skipped > 0 ? `, ${files(copy.skipped)} already there and not sent again` : "";
  // The paths only: each reason is the provider's own words, which copy_status gives as a tool result.
  const named = copy.refused.slice(0, REFUSED_NAMED).map((file) => file.path);
  const more = copy.refused.length > REFUSED_NAMED ? ` and ${copy.refused.length - REFUSED_NAMED} more` : "";
  const refused =
    copy.refused.length > 0
      ? `, and ${files(copy.refused.length)} refused by the provider (${named.join(", ")}${more}; copy_status says why)`
      : "";
  return `${copy.sent} of ${files(copy.total)} sent${skipped}${refused}`;
}

/** What the agent is told, in the runtime's words; the agent tells the operator in theirs. */
export function copyReportText(copy: CopyProgress, to: string): string {
  const name = `the Memory Space ${copy.space}`;
  switch (copy.state) {
    case "done": {
      const arrived =
        copy.received >= copy.total
          ? `All ${files(copy.total)} are at ${to} with the same bytes`
          : `${to} holds ${copy.received} of ${files(copy.total)} with the same bytes, so some did not arrive`;
      return `The copy of ${name} to ${to} is done. ${arrived} (${counts(copy)}). The new space${copy.target ? ` ${copy.target}` : ""} is connected here${copy.sourceId ? ` as source ${copy.sourceId}` : ""} and used by itself in the projects the card named. The original is unchanged and still used where it was. Tell the operator plainly, then offer to use the new space in the original's other projects too (memory_accounts action=update), and leave retiring the original to them.`;
    }
    case "failed":
      return `The copy of ${name} to ${to} stopped: ${copy.error ?? "it failed"}. ${counts(copy)} before it stopped. The original is unchanged. Tell the operator what stopped it, and offer to start it again with memory_accounts action=copy_start: it picks up${copy.target ? ` in ${copy.target}` : ""} where it stopped, and files already there are not sent twice.`;
    case "interrupted":
      return `The copy of ${name} to ${to} was interrupted: the instance restarted while it ran, after ${counts(copy)}. Nothing more is sent until it starts again. Tell the operator, and offer to pick it up with memory_accounts action=copy_start: the card names the same space${copy.target ? `, ${copy.target}` : ""}, and files already there are not sent twice.`;
    case "running":
      return `The copy of ${name} to ${to} is running: ${counts(copy)} so far.`;
  }
}

/** The turn a copy's end, or its interruption, is delivered as. */
export function copyReportDelivery(copy: CopyProgress & { reportTo: string }, to: string): DeliverSessionInputParams {
  const warn = copy.state !== "done" || copy.received < copy.total;
  return {
    sessionKey: copy.reportTo,
    // One report per copy and ending: a retry, or the boot after a second restart, is harmless.
    idempotencyKey: `${MEMORY_COPY_ENTRY_TYPE}:${copy.id}:${copy.state}`,
    steerMode: "defer",
    input: {
      kind: "system",
      type: MEMORY_COPY_ENTRY_TYPE,
      text: copyReportText(copy, to),
      severity: warn ? "warn" : "info",
      data: {
        source: MEMORY_COPY_ENTRY_TYPE,
        copyId: copy.id,
        space: copy.space,
        account: copy.account,
        state: copy.state,
        ...(copy.target ? { target: copy.target } : {}),
        sent: copy.sent,
        skipped: copy.skipped,
        received: copy.received,
        total: copy.total,
        refused: copy.refused.length,
        ...(copy.sourceId ? { sourceId: copy.sourceId } : {}),
      },
    },
  };
}

/** Tells the chat whose card started the copy how it ended. Never throws: a report lost is logged, and the copy stands. */
export async function reportCopy(copy: CopyProgress): Promise<void> {
  const deliver = seam.deliver;
  const reportTo = copy.reportTo;
  if (!deliver || !reportTo) {
    return;
  }
  try {
    // Inside the try: a database that cannot be read (a shutdown, a busy moment) loses the report, never the process.
    const account = readStoredMemoryAccount(copy.account);
    const to = (account ? addableProvider(account.provider)?.name : undefined) ?? "the provider";
    await deliver(copyReportDelivery({ ...copy, reportTo }, to));
    log.info(`evt=memory_copy_reported copy=${copy.id} state=${copy.state}`);
  } catch (error) {
    log.warn(`evt=memory_copy_report_failed copy=${copy.id} state=${copy.state} error=${String(error)}`);
  }
}
