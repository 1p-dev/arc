/**
 * The ways a harness can run, in a line each, for the agent to say before it sets one up (Frank, 22 Nov 2026: "there
 * are lots of options the agents job is to know them and help them get what they want quickly"). Every fact is the
 * harness's definition's or the catalogue's, so a skill never restates which accounts serve which harness or how they
 * bill.
 */

import { type HarnessDefinition, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { PROTOCOL_PROXY_ENDPOINTS, protocolProxyEndpointById } from "../../gateway/protocol-proxy-endpoints.js";
import { providerDisplayName } from "../providers/provider-issue.js";

/** One way the harness runs: through Arc's endpoint always, on which accounts and models. */
export type HarnessSetupOption = { recommended: boolean; says: string };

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

/** Whether the harness's wire reaches other families' models: its surface translates, or has a translating sibling. */
function reachesOtherFamilies(harness: HarnessDefinition): boolean {
  const own = harness.endpoint?.surface;
  if (!own) {
    return false;
  }
  const endpoint = protocolProxyEndpointById(own);
  return (
    endpoint.translate || PROTOCOL_PROXY_ENDPOINTS.some((entry) => entry.wire === endpoint.wire && entry.translate)
  );
}

const OTHER_MODELS =
  "Any other provider's models: give its agent a routing profile with them (the routing tool's set_profile, then assign_profile) and put an account of that provider in its list; one that bills goes in once the operator approves it on a card.";

/**
 * The ways it runs, every one through Arc's endpoint (Frank, 22 Nov 2026: no harness keeps its own keys): on its own
 * family's accounts, recommended, and, where its wire reaches other families, on any other provider's models through a
 * routing profile.
 */
export function harnessSetupOptions(harness: HarnessDefinition): HarnessSetupOption[] {
  // The one waiver (Frank, 26 Nov 2026): on the person's own sign-in, on its paired computer, never through the endpoint.
  if (harnessRunsOnOwnSignIn(harness.id)) {
    return [
      {
        recommended: true,
        says: `On the person's own Google sign-in, on one paired computer: installed and signed in there by hand (the ${harness.setupSkill} skill), with its agent set to run on that computer. It never goes through Arc's endpoint and never runs on this installation; its models are the ones that sign-in serves.`,
      },
    ];
  }
  if (!harness.provider) {
    return [
      {
        recommended: true,
        says: `Through Arc's endpoint on ${LIST}. It has no provider of its own, so its list starts empty: it runs on any account put there, with a model of that account's provider chosen for it or a routing profile; one that bills goes in once the operator approves it on a card.`,
      },
    ];
  }
  return [
    { recommended: true, says: `Through Arc's endpoint on ${LIST}. ${familyLine(harness, harness.provider)}` },
    ...(reachesOtherFamilies(harness) ? [{ recommended: false, says: OTHER_MODELS }] : []),
  ];
}
