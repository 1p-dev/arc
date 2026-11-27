/**
 * How the `providers` tool lists an account held on a computer (plan A-1126-42): the user's own Google sign-in in their
 * own Antigravity CLI on one computer, which Arc sends instructions to. Its `onboard.status` row carries the facts
 * (`machineSignIn`); this says them as one plain line: the computer, the plan, the status, that it is used for
 * Antigravity only, and the email, marked when the person told it and nothing checked it.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";

type MachineSignInFacts = {
  computerName?: string;
  status?: string;
  plan?: string;
  email?: string;
  emailUnchecked?: boolean;
  onlyHarness?: string;
  restingUntil?: number;
};

/** What each status means for the person, in the tool's words. */
const STATUS_WORDS: Record<string, string> = {
  "signed-in": "signed in",
  "needs-verifying": "needs verifying (Google asks the person to verify the account before Antigravity runs on it)",
  expired: "signed out (the person signs in again on that computer, with the antigravity-setup skill)",
};

function factsOf(row: Record<string, unknown>): MachineSignInFacts | undefined {
  const raw = row.machineSignIn;
  return raw && typeof raw === "object" ? (raw as MachineSignInFacts) : undefined;
}

/** The account's line, or none for a row that is not an account held on a computer. */
export function machineSignInLine(row: Record<string, unknown>): string | undefined {
  const facts = factsOf(row);
  if (!facts) {
    return undefined;
  }
  const harness = facts.onlyHarness
    ? (harnessDefinitionOf(facts.onlyHarness)?.displayName ?? facts.onlyHarness)
    : undefined;
  const onlyFor = harness?.replace(/ CLI$/u, "") ?? "Antigravity";
  const parts = [
    `Google Antigravity, signed in on ${facts.computerName ?? "its computer"}.`,
    `Plan: ${facts.plan ?? "not known yet"}.`,
    `Status: ${(facts.status && STATUS_WORDS[facts.status]) ?? facts.status ?? "not known"}.`,
    `Used for ${onlyFor} only.`,
  ];
  if (facts.email) {
    parts.push(`Email: ${facts.email}${facts.emailUnchecked ? " (as told, not checked)" : ""}.`);
  }
  if (typeof facts.restingUntil === "number") {
    parts.push(`At its Google limit until ${new Date(facts.restingUntil).toISOString()}.`);
  }
  return parts.join(" ");
}

/** The row with its `signIn` line, when it is an account held on a computer; any other row as it came. */
export function withMachineSignInLine(row: Record<string, unknown>): Record<string, unknown> {
  const line = machineSignInLine(row);
  return line ? { ...row, signIn: line } : row;
}
