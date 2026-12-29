import type { HarnessPoolListEntry, HarnessReadyAccount } from "@/gateway/harnessPool";
import { providerDisplayName } from "@/lib/provider-display";
import { standingOf } from "./model";

type ReadinessRow =
  | Pick<HarnessReadyAccount, "provider" | "state" | "restingUntil" | "reason" | "switchedOffProvider">
  | Pick<HarnessPoolListEntry, "provider" | "state" | "restingUntil" | "reason" | "routerAccount">;

function uniqueProviderNames(providers: readonly string[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const provider of providers) {
    const label = providerDisplayName(provider);
    if (!seen.has(label)) {
      seen.add(label);
      names.push(label);
    }
  }
  return names;
}

/** Natural English list join ("ChatGPT", "ChatGPT and Claude", "ChatGPT, Claude and OpenAI"). */
export function joinProviderNames(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function switchedOffProviderNames(accounts: readonly ReadinessRow[], now: number): string[] {
  const providers: string[] = [];
  for (const entry of accounts) {
    if (standingOf(entry, now) === "provider-switched-off") {
      const switchedOff = "switchedOffProvider" in entry ? entry.switchedOffProvider : undefined;
      providers.push(switchedOff ?? entry.provider);
    }
  }
  return uniqueProviderNames(providers);
}

/** Lead text before the "Accounts & Pools." link when a harness's providers are switched off. */
export function providerSwitchedOffLead(names: readonly string[]): string {
  if (names.length === 0) {
    return "This provider is switched off, so requests to it are refused. Switch it on in";
  }
  if (names.length === 1) {
    return `${names[0]} is switched off, so requests to it are refused. Switch it on in`;
  }
  return `${joinProviderNames(names)} are switched off, so requests to them are refused. Switch them on in`;
}

export function providerSwitchedOffTitle(
  account: Pick<HarnessReadyAccount, "provider" | "switchedOffProvider">,
): string {
  const name = providerDisplayName(account.switchedOffProvider ?? account.provider);
  return `${name} is switched off, so requests to it are refused. Switch it on in Accounts & Pools.`;
}
