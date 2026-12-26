/** Takes lines out of an open Inbox entry on who pays once Arc works differently from what they say. */

/** Words that only such a line has. */
const RETIRED = ["the chat now goes back to its own account afterwards"];

/** The text without those lines: a list left empty goes with its heading and step. Undefined when no list is left. */
export function withoutRetiredLines(context: string): string | undefined {
  const blocks = context.split("\n\n").map((block) =>
    block
      .split("\n")
      .filter((line) => !RETIRED.some((words) => line.includes(words)))
      .join("\n"),
  );
  const kept = blocks.filter((_, index) => [index - 1, index, index + 1].every((at) => blocks[at] !== ""));
  return kept.some((block) => block.startsWith("- ")) ? kept.join("\n\n") : undefined;
}

/** Corrects the open entries raised under these keys, or withdraws one that tells nothing else. */
export async function retireLinesOfOpenEntries(dedupeKeys: readonly string[]): Promise<void> {
  const operator = await import("../../channels/operator/registry.js");
  for (const key of dedupeKeys) {
    const open = operator.findOpenOperatorEntryByDedupeKey(key);
    if (!open) {
      continue;
    }
    const told = operator.getOperatorRequest(open.id)?.context ?? "";
    if (!RETIRED.some((words) => told.includes(words))) {
      continue;
    }
    const context = withoutRetiredLines(told);
    if (context) {
      operator.updateOperatorQuestionText({ requestId: open.id, context });
    } else {
      await operator.cancelOperatorRequest({ requestId: open.id, reason: "superseded", notifyReplyTarget: false });
    }
  }
}
