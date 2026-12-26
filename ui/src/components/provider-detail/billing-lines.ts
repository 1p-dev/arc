import { phraseInUse, type UsedForRow } from "@/gateway/accountUsedFor";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { ROUTING_KIND_LABELS } from "@/lib/provider-kinds";

/** One way the account bills, and the uses that bill that way, in the Used for panel's words. */
export type BillingLine = { phrase: BillingPhrase; kinds: string[] };

/**
 * How one account bills, from the runtime's Used for answer (`providers.usedFor`):
 * one line per phrase, in the order the answer gives its uses, each with the
 * uses it covers. The phrases are the runtime's; nothing here works one out
 * from the account's kind. No answer gives no lines, and the modal then says
 * nothing about billing it cannot back.
 */
export function billingLines(rows: ReadonlyArray<Pick<UsedForRow, "kind" | "phrase" | "planInUse">> | undefined): BillingLine[] {
  const lines: BillingLine[] = [];
  for (const row of rows ?? []) {
    const label = ROUTING_KIND_LABELS[row.kind];
    const phrase = phraseInUse(row);
    const line = lines.find((entry) => entry.phrase === phrase);
    if (line) line.kinds.push(label);
    else lines.push({ phrase, kinds: [label] });
  }
  return lines;
}

/** "Chat, describing images and reading PDFs": the uses as one phrase, in sentence case. */
export function kindsInWords(kinds: readonly string[]): string {
  const words = kinds.map((kind, index) => (index === 0 ? kind : kind.charAt(0).toLowerCase() + kind.slice(1)));
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}
