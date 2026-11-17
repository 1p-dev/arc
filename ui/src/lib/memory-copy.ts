/**
 * What a Memory Space's page says about its latest copy to another memory provider (memory-space-providers, section
 * 07, "Migrating a space to Fold"; section 09). The copy itself is agent driven: Copy to opens a chat with main, which
 * plans it, raises the operator's card and reports the end there. The page only shows how the latest copy stands, in
 * one line. The facts are the runtime's (`memory_accounts.copy_status`); the words are here, and the provider is only
 * ever named by the `providerName` the runtime gives, never by an id.
 */

import type { CopyProgress, MemoryAccountsAnswer } from "@/gateway/memoryAccountsApi";

/** "1 file", "12 files". */
export function filesCount(count: number): string {
  return count === 1 ? "1 file" : `${count.toLocaleString()} files`;
}

/** The provider a space can be copied to, by name: an added account's that takes a copy, else one the runtime offers. */
export function copyProviderName(answer: MemoryAccountsAnswer | undefined): string | undefined {
  const account = (answer?.accounts ?? []).find((entry) => !entry.own && entry.declares.copiesIn);
  return account?.providerName ?? (answer?.providers ?? []).find((provider) => provider.declares.copiesIn)?.name;
}

/** The files dealt with so far: sent, already there and skipped, or refused by the provider. */
function handled(copy: Pick<CopyProgress, "sent" | "skipped" | "refused">): number {
  return copy.sent + copy.skipped + copy.refused.length;
}

/** A copy that is done but whose files did not all arrive: the provider holds fewer than there were. */
export function copyPartial(copy: Pick<CopyProgress, "state" | "received" | "total">): boolean {
  return copy.state === "done" && copy.received < copy.total;
}

/** The pill's few words. */
export function copyPillText(copy: CopyProgress, to: string): string {
  switch (copy.state) {
    case "running":
      return copy.total === 0 ? `Copying to ${to}` : `Copying to ${to}: ${handled(copy).toLocaleString()} of ${copy.total.toLocaleString()}`;
    case "done":
      return copyPartial(copy) ? `Copied to ${to}, some files missing` : `Copied to ${to}`;
    case "failed":
      return `Copy to ${to} stopped`;
    case "interrupted":
      return `Copy to ${to} interrupted`;
  }
}

/** The whole of it in a sentence, for the pill's tooltip and a screen reader. */
export function copyStatusLine(copy: CopyProgress, to: string): string {
  const skipped = copy.skipped > 0 ? `, ${copy.skipped.toLocaleString()} already there` : "";
  const refused = copy.refused.length > 0 ? `, ${copy.refused.length.toLocaleString()} refused` : "";
  switch (copy.state) {
    case "running":
      if (copy.total === 0) return `Getting the files ready to copy to ${to}.`;
      return `${copy.sent.toLocaleString()} of ${filesCount(copy.total)} sent to ${to}${skipped}${refused}.`;
    case "done":
      if (copy.total === 0) return `Copied to ${to}: there were no files to send.`;
      return copy.received >= copy.total
        ? `All ${filesCount(copy.total)} are at ${to}, with the same bytes. The copy there is connected and used by itself.`
        : `${to} holds ${copy.received.toLocaleString()} of ${filesCount(copy.total)} with the same bytes${refused}. The copy there is connected and used by itself.`;
    case "failed":
      return `${copy.error ?? "The copy stopped."} ${copy.sent.toLocaleString()} of ${filesCount(copy.total)} were sent${skipped}. Ask main to pick it up: Copy to ${to} opens a chat.`;
    case "interrupted":
      return `The instance restarted while it ran, after ${copy.sent.toLocaleString()} of ${filesCount(copy.total)}${skipped}. Ask main to pick it up: Copy to ${to} opens a chat.`;
  }
}

/** The pill's dot: how the copy stands, in the status hues. */
export function copyTone(copy: Pick<CopyProgress, "state" | "received" | "total">): "info" | "success" | "warning" {
  if (copy.state === "running") return "info";
  return copy.state === "done" && !copyPartial(copy) ? "success" : "warning";
}
