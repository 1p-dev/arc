/**
 * Where a harness start looked for an account, and what to do when no account pool is set. One wording for the start's
 * two checks (`agents/agent-harness/no-usable-account.ts`, `acp/control-plane/harness-endpoint.ts`).
 */

import { harnessDisplayName, isEndpointRoutedHarness } from "../../canon/harnesses/index.js";

/** What pays for a start: an account pool by name, or with none set the list of the agent's own harness. */
export type StartAccountSource = { pool: string } | { listOf: string };

/** The accounts a start on `harness` was checked on (`listedAccountsWithNoPool` when no pool is set). */
export function startAccountSourceWords(source: StartAccountSource, harness: string): string {
  if ("pool" in source) {
    return `account pool "${source.pool}"`;
  }
  const list = `${harnessDisplayName(source.listOf)}'s account list`;
  return source.listOf === harness
    ? list
    : `${list} or among ${harnessDisplayName(harness)}'s own sign-ins in Default Pool`;
}

/**
 * How a start with no account pool set gets one that can pay. An agent on a harness with its own sign-in has no Account
 * pool setting, so its pool is picked for the chat, which the page offers while Run on is Arc and there are several.
 * Such an agent runs on a paired computer, where only Claude Code and Codex get as far as their accounts: both are in
 * that menu.
 */
export function noPoolSetFix(params: { ownHarness: string; harness: string; forAgent?: boolean }): string {
  const { ownHarness, harness, forAgent } = params;
  if (isEndpointRoutedHarness(ownHarness)) {
    return "No account pool is set: choose one that has such an account in the agent's settings (Account pool).";
  }
  if (forAgent) {
    return "No account pool is set: ask a person to start this chat with one that has such an account.";
  }
  return `No account pool is set: in a new chat, choose Arc under Run on, pick a pool that has such an account beside the model, then choose ${harnessDisplayName(harness)}. Where no pool can be picked, run the model on Arc.`;
}
