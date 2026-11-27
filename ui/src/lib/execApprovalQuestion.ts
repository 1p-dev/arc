/**
 * The question an approval asks, in one sentence: "Can Nova use Python?"
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 5).
 *
 * A copy across the wire. The owner is `describeExecApprovalQuestion` in
 * runtime/src/infra/exec-approval-reply.ts, which Telegram and the other chat
 * channels read, and runtime/src/infra/exec-approval-question.ui-parity.test.ts
 * fails when the two drift, so the card and the phone never ask different
 * questions about one command. Programs are named by the shared program map
 * (`describeProgram`), which is also what draws their icons.
 *
 * Pure, and imported relatively, so the runtime's parity test can load it.
 */

import { describeProgram } from "./permissionModes";

export type ExecApprovalQuestionFacts = {
  /** The agent's display name; the question says "this agent" without one. */
  agentName?: string | null;
  /** Every program the command needs that is not allowed yet. */
  programs?: readonly string[] | null;
  /** A recursive forced delete, which is asked about as a delete. */
  recursiveForceDelete?: boolean | null;
  /** What that delete would remove. */
  deleteTargets?: readonly string[] | null;
  /**
   * A take-on card (`openCommand`): the runtime asks whether the agent may send
   * a contact's work to a coding harness, so the question is about the work,
   * not a program.
   */
  openCommand?: boolean | null;
};

/** How many things the question names before it says "and N more". */
const NAMED_IN_FULL = 3;

/** "a", "a and b", "a, b and c". */
export function joinInWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function listCapped(items: readonly string[]): string {
  if (items.length <= NAMED_IN_FULL) return joinInWords(items);
  return joinInWords([...items.slice(0, NAMED_IN_FULL), `${items.length - NAMED_IN_FULL} more`]);
}

/** The programs in plain words, each once: python and python3 are both "Python". */
export function programLabels(programs: readonly string[]): string[] {
  const labels: string[] = [];
  for (const program of programs) {
    const trimmed = program.trim();
    if (!trimmed) continue;
    const label = describeProgram(trimmed).label;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

export type ExecApprovalAlwaysChoice = { label: string; title: string; note?: string };

/**
 * How the Always answer is worded: a copy of `describeAlwaysChoice` in
 * runtime/src/infra/exec-approval-reply.ts, pinned by the same parity test, so
 * the card, the notifications panel, the chat buttons, Telegram and `/approve`
 * all say the same. On a delete, Always keeps the program for good: rm in any
 * form runs without asking from then on, while a recursive forced delete still
 * needs the agent's own confirmation and the hard stops still apply.
 */
export function describeAlwaysChoice(facts: ExecApprovalQuestionFacts): ExecApprovalAlwaysChoice {
  const who = facts.agentName?.trim() || "this agent";
  const labels = joinInWords(programLabels(facts.programs ?? [])) || "this program";
  const title = `Let ${who} use ${labels} from now on, with any arguments`;
  if (facts.recursiveForceDelete !== true) return { label: "Always", title };
  const note =
    `Always lets ${who} run ${labels} in any form from now on without asking you. ` +
    `A recursive forced delete still needs ${who}'s own confirmation, and the protected places can never be deleted.`;
  return { label: `Always allow ${labels}`, title: note, note };
}

export function describeExecApprovalQuestion(facts: ExecApprovalQuestionFacts): string {
  const who = facts.agentName?.trim() || "this agent";
  if (facts.openCommand === true) return `Can ${who} take on this work?`;
  if (facts.recursiveForceDelete === true) {
    const targets = (facts.deleteTargets ?? []).map((target) => target.trim()).filter(Boolean);
    return targets.length > 0 ? `Can ${who} delete ${listCapped(targets)}?` : `Can ${who} delete these files?`;
  }
  const labels = programLabels(facts.programs ?? []);
  return labels.length > 0 ? `Can ${who} use ${listCapped(labels)}?` : `Can ${who} run this command?`;
}
