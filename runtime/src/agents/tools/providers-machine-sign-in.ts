/**
 * How the `providers` tool lists an account held on a computer (`type: "machine"`, canon `machine-sign-in.ts`).
 * Delegates wording to the harness's extension-registered `HarnessSignIn.formatAccountLine` hook when available
 * (preserving exact Antigravity wording) and falls back to a provider-neutral line for any other own-sign-in provider.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { harnessSignIn, harnessSignInForProvider } from "../harnesses/sign-in.js";

type MachineSignInFacts = {
  computerName?: string;
  status?: string;
  plan?: string;
  planAt?: number;
  email?: string;
  emailUnchecked?: boolean;
  onlyHarness?: string;
  restingUntil?: number;
};

const GENERIC_STATUS_WORDS: Record<string, string> = {
  "signed-in": "signed in",
  "needs-verifying": "needs verifying",
  expired: "signed out",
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
  const onlyHarnessDisplayName = facts.onlyHarness
    ? (harnessDefinitionOf(facts.onlyHarness)?.displayName ?? facts.onlyHarness)
    : undefined;
  const provider = typeof row.provider === "string" ? row.provider : undefined;
  const hook =
    (facts.onlyHarness ? harnessSignIn(facts.onlyHarness) : undefined) ??
    (provider ? harnessSignInForProvider(provider) : undefined);
  if (hook?.formatAccountLine) {
    return hook.formatAccountLine({
      ...facts,
      ...(onlyHarnessDisplayName ? { onlyHarnessDisplayName } : {}),
    });
  }
  const onlyFor = onlyHarnessDisplayName?.replace(/ CLI$/u, "") ?? facts.onlyHarness ?? provider ?? "its harness";
  const label = hook?.accountWords ?? provider ?? "Own sign-in";
  const planText = facts.plan
    ? `${facts.plan}${typeof facts.planAt === "number" ? ` (last read ${new Date(facts.planAt).toISOString()})` : ""}`
    : "not known yet";
  const parts = [
    `${label}, signed in on ${facts.computerName ?? "its computer"}.`,
    `Plan: ${planText}.`,
    `Status: ${(facts.status && GENERIC_STATUS_WORDS[facts.status]) ?? facts.status ?? "not known"}.`,
    `Used for ${onlyFor} only.`,
  ];
  if (facts.email) {
    parts.push(`Email: ${facts.email}${facts.emailUnchecked ? " (as told, not checked)" : ""}.`);
  }
  if (typeof facts.restingUntil === "number") {
    parts.push(`At its limit until ${new Date(facts.restingUntil).toISOString()}.`);
  }
  return parts.join(" ");
}

/** The row with its `signIn` line, when it is an account held on a computer; any other row as it came. */
export function withMachineSignInLine(row: Record<string, unknown>): Record<string, unknown> {
  const line = machineSignInLine(row);
  return line ? { ...row, signIn: line } : row;
}
