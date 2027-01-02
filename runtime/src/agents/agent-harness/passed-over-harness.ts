/**
 * The line a new chat, or the agent that started one, gets when a routing entry's harness was passed over at the start:
 * where the chat runs, why not on the harness the entry names, and how to change that. It names no account.
 */

import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { withoutNothingWasStarted } from "../../canon/nothing-started.js";
import { ALLOWED_HARNESSES_SETTING } from "../harness-permissions/index.js";

type PassedOverEntry = { harness: ChainEntryHarness; code: string; reason: string };

const harnessName = (harness: ChainEntryHarness): string =>
  harness === "arc" ? "Arc" : HARNESSES[harness].displayName;

/** A read-only agent's entry for Arc: the refusal's own words advise a harness, which this chat may already run on. */
const readOnlyOnArc = (entry: PassedOverEntry): boolean =>
  entry.harness === "arc" && entry.code === "harness_read_only_unsupported";

/** What to change for a new chat to get the entry's harness; empty where the refusal's own words say it. */
function howToFix(
  entry: PassedOverEntry,
  inNewChat = `To run on ${harnessName(entry.harness)} in a new chat,`,
): string {
  if (readOnlyOnArc(entry)) {
    return `${inNewChat} change "What it may change" on the agent's page.`;
  }
  // A harness's refusal for want of an account says its own fix, or to ask the operator (`no-usable-account.ts`).
  if (entry.code === "pool_no_usable_account" && entry.harness !== "arc") {
    return "";
  }
  switch (entry.code) {
    case "claude_sign_in_no_extra_usage":
    case "harness_settings_unreadable":
    case "own_sign_in_taken_out":
    case "pool_unreadable":
      return "";
    case "ordinary_agent_harness_unsupported":
      // No setting gets it there: the refusal names the ones it can run on.
      return "Choose one of them, or Arc, under Run on.";
    case "acp_disabled":
      return `${inNewChat} turn on \`acp.enabled\` in this installation's settings.`;
    case "acp_harness_not_allowed":
      return `${inNewChat} add it to \`${ALLOWED_HARNESSES_SETTING}\` in this installation's settings.`;
    case "pool_harness_not_allowed":
    case "pool_allowed_harnesses_invalid":
      return `${inNewChat} change the pool's allowed harnesses or pick another pool.`;
    case "pool_sign_in_resting":
      return `${inNewChat} wait until the sign-in is free again.`;
    default:
      break;
  }
  if (entry.code === "pool_sign_in_none_usable" && entry.reason.includes("computer is offline")) {
    return `${inNewChat} bring its computer online.`;
  }
  return entry.code.startsWith("pool_")
    ? `${inNewChat} check the pool's accounts on Accounts & Pools.`
    : `${inNewChat} change the routing entry or the agent's settings.`;
}

function whyPassedOver(entry: PassedOverEntry): string {
  // This refusal's own words name the account.
  if (entry.code === "removed_account") {
    return `an account ${harnessName(entry.harness)} would run on was removed.`;
  }
  if (readOnlyOnArc(entry)) {
    return "the agent is set to change nothing (read-only), so it cannot run on Arc.";
  }
  const reason = withoutNothingWasStarted(entry.reason);
  return /[.!?]$/u.test(reason) ? reason : `${reason}.`;
}

/** The refusal of a start whose model can't run in the place chosen for it: why, and what to change. */
export function chosenPlaceRefusal(entry: PassedOverEntry, options?: { redactSignInLocations?: boolean }): string {
  const fix = options?.redactSignInLocations ? "" : howToFix(entry, `To run on ${harnessName(entry.harness)},`);
  return [whyPassedOver(entry), fix, "Nothing was started."].filter(Boolean).join(" ");
}

/** The line, or undefined when no entry for another harness was passed over. The first one passed over is the one told. */
export function passedOverHarnessNote(
  runsOn: ChainEntryHarness,
  passedOver: readonly PassedOverEntry[],
  /** Read by the agent that started the chat, in a chat of its own. */
  forStarter?: boolean,
  /** The model that runs instead, for a start that went on past a harness at its limit. */
  model?: string,
  options?: { redactSignInLocations?: boolean },
): string | undefined {
  const entry = passedOver.find(({ harness }) => harness !== runsOn);
  if (!entry) {
    return undefined;
  }
  const shownModel = options?.redactSignInLocations ? undefined : model;
  const where = shownModel ? `${harnessName(runsOn)} with ${shownModel}, and stays there` : harnessName(runsOn);
  const fix = options?.redactSignInLocations ? "" : howToFix(entry);
  return `${forStarter ? "The new chat" : "This chat"} runs on ${where}: ${whyPassedOver(entry)}${fix ? ` ${fix}` : ""}`.trimEnd();
}
