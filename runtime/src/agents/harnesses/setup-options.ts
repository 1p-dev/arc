/**
 * The ways a harness can run, in a line each, for the agent to say before it sets one up (Frank, 22 Nov 2026: "there
 * are lots of options the agents job is to know them and help them get what they want quickly"). Every fact is the
 * harness's definition's or the catalogue's, so a skill never restates which accounts serve which harness or how they
 * bill.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { providerDisplayName } from "../providers/provider-issue.js";

export type HarnessSetupOption = { account: "arc" | "own"; recommended: boolean; says: string };

const LIST = "the accounts in its list (Admin, Harnesses), moving between them at a limit";

/** How the harness's own family's accounts bill and join its list, from the catalogue's plan fact. */
function familyLine(harness: HarnessDefinition, provider: string): string {
  const name = providerDisplayName(provider);
  switch (curatedProviderAccount(provider)?.plan) {
    case "oauth":
      return `A ${name} sign-in joins it by itself and runs on that subscription, nothing per use; a ${name} key bills per use and never starts ${harness.displayName} on its own models.`;
    case "always":
      return `${name} accounts join it by themselves and run on their plan, nothing per use.`;
    default:
      // A key that bills per use never joins a list by itself (`gateway/harness-pool/list.ts`).
      return `A ${name} key bills per use, so it joins the list only once the operator approves it on a card.`;
  }
}

function arcOption(harness: HarnessDefinition): string {
  if (!harness.provider) {
    return `On Arc's account: it runs through Arc's endpoint on ${LIST}. It has no provider of its own, so its list starts empty: it runs on any account put there, with a model of that account's provider chosen for it; one that bills goes in once the operator approves it on a card.`;
  }
  // The strict Anthropic surface serves Anthropic's models alone; the OpenAI surface serves any provider's.
  const others =
    harness.endpoint?.surface === "openai"
      ? ` Another provider's account serves it for that provider's models once it is in the list and one of its models is chosen; one that bills goes in once the operator approves it on a card.`
      : "";
  return `On Arc's account: it runs through Arc's endpoint on ${LIST}. ${familyLine(harness, harness.provider)}${others}`;
}

function ownOption(harness: HarnessDefinition): string {
  const name = providerDisplayName(harness.provider ?? harness.displayName);
  switch (harness.login.kind) {
    case "canonical-oauth":
      return `On its own sign-in: the ${name} sign-in on Accounts, projected into its own login, so it talks to ${name} directly, outside Arc's list and its limits.`;
    case "native-login":
      return `On its own login: ${harness.displayName}'s own sign-in in its home, which the person completes in a terminal (${harness.install.binary}); Arc cannot see it or sign it in.`;
    case "none":
      return `${harness.displayName} has no sign-in of its own in Arc: it runs only through Arc's endpoint.`;
  }
}

export function harnessSetupOptions(harness: HarnessDefinition): HarnessSetupOption[] {
  // A harness with no sign-in of its own (GitHub Copilot CLI, Gemini CLI) has the one way, through Arc's endpoint.
  const ownLogin = harness.login.kind !== "none";
  const viaArc = harness.endpoint !== undefined || !ownLogin;
  return [
    ...(viaArc ? [{ account: "arc" as const, recommended: true, says: arcOption(harness) }] : []),
    ...(ownLogin ? [{ account: "own" as const, recommended: !viaArc, says: ownOption(harness) }] : []),
  ];
}
