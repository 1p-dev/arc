/**
 * Whether a start on the agent's own harness keeps the account its chosen routing entry names. No start hands an
 * entry's account to the session: the session has it only when it reads the same entry itself, from the agent's routing
 * profile or its harness's own rule, or when its own sign-in on the agent's computer is that account. Any other start
 * would run on whichever account comes first, so it is refused.
 */

import { formatChainEntry, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { HARNESSES, isMachineSignedInHarness, ownSignInProviderOf } from "../../canon/harnesses/index.js";
import { machineSignInTargetOfProfile } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  chainEntryCandidate,
  type HarnessModelCandidate,
  isForAnotherHarness,
  readHarnessSessionCandidates,
} from "../../gateway/harness-pool/session-profile.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import type { HarnessAgentTarget } from "./start-target.js";

/** An earlier entry refused for one of these is one the session passes over too, so it still comes to the chosen one. */
const SESSION_PASSES_OVER = new Set(["pool_no_usable_account", "harness_model_wire_unsupported", "removed_account"]);

type OwnHarnessEntry = {
  /** The entry as written: one that names its model without a provider names an account all the same. */
  raw: string;
  target: Pick<HarnessAgentTarget, "row" | "machine">;
  cfg: PlayerOneConfig;
  /** The model picked for this chat, which it runs instead of the entry's. */
  pickedModel?: string;
  /** The entries refused before this one. */
  passedOver: readonly { harness: string; code: string }[];
  /** Every entry before this one, as written. */
  earlier: readonly string[];
};

/** Whether the entry is the one the session starts on: those it reads before it are ones this start passed over too. */
function sessionReadsEntry({ raw, target: { row }, cfg, passedOver, earlier }: OwnHarnessEntry): boolean {
  const entry = chainEntryCandidate(raw);
  if (!entry || passedOver.some(({ harness, code }) => harness === row.harness && !SESSION_PASSES_OVER.has(code))) {
    return false;
  }
  try {
    const { models } = readHarnessSessionCandidates({ harness: row.harness, cfg, profile: row.routingProfile });
    const same = (a: HarnessModelCandidate, b: HarnessModelCandidate) =>
      a.provider === b.provider && a.id === b.id && a.profileId === b.profileId;
    const at = models.findIndex((model) => same(model, entry));
    // One written for another harness was tried there, not passed over here: the session would start on it.
    const before = earlier.flatMap((written) =>
      isForAnotherHarness(written, row.harness) ? [] : (chainEntryCandidate(written) ?? []),
    );
    return at >= 0 && models.slice(0, at).every((model) => before.some((passed) => same(model, passed)));
  } catch {
    // Unread, nothing says the session would keep the account.
    return false;
  }
}

/** The account a model is named with (`provider/model@account`), when it names one. */
function accountNamedWith(model: string): string | undefined {
  return splitTrailingAuthProfile(splitTrailingThinkingLevel(model).ref).profile?.trim() || undefined;
}

/** The refusal of a start that would drop the account its entry names; undefined when the session keeps it. */
export function ownHarnessEntryAccountRefusal(
  params: OwnHarnessEntry,
): { ok: false; code: string; error: string } | undefined {
  const { raw, target, pickedModel } = params;
  const { row, machine } = target;
  const parsed = splitTrailingThinkingLevel(raw);
  const { model, profile } = splitTrailingAuthProfile(parsed.ref);
  const profileId = profile?.trim();
  if (!profileId) {
    return undefined;
  }
  const name = HARNESSES[row.harness].displayName;
  const refuse = (why: string, orElse: string) => ({
    ok: false as const,
    code: "entry_account_not_held",
    error: `The routing entry ${formatChainEntry(model, parsed.thinking, parsed.harness)} names an account, but ${why}. Take the account out of the entry, or ${orElse}. Nothing was started.`,
  });
  if (isMachineSignedInHarness(row.harness)) {
    const signIn = machineSignInTargetOfProfile(profileId, ownSignInProviderOf(row.harness));
    return signIn && signIn.nodeId === machine?.nodeId && (signIn.home ?? "") === (row.signInHome ?? "")
      ? undefined
      : refuse(`${row.agentId} runs on another ${name} sign-in`, `name the sign-in ${row.agentId} runs on`);
  }
  // The chat's own model comes before every entry; it keeps the account only when it names the same one.
  const ownModel = pickedModel?.trim() || row.model;
  if (ownModel && accountNamedWith(ownModel) === profileId) {
    return undefined;
  }
  if (pickedModel?.trim()) {
    return refuse(
      "this chat runs on the model picked for it, on any account that serves it",
      "start the chat without picking a model",
    );
  }
  if (row.model) {
    return refuse(
      `${row.agentId} runs on its own model, on any account that serves it`,
      `take the model off ${row.agentId}`,
    );
  }
  return sessionReadsEntry(params)
    ? undefined
    : refuse(
        `a chat of ${row.agentId} on ${name} doesn't take its account from this entry`,
        `put the entry in ${row.agentId}'s routing profile or in ${name}'s own routing rule`,
      );
}
