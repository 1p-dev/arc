/**
 * The memory providers' cards (section 08, "Billing choices are cards"): what
 * a card names, built from what the account's provider declares, and what an
 * approved card writes, through the same runtime methods the pages use. The
 * `memory_accounts` tool raises them; the permission requests host applies an
 * approved one here.
 */

import type {
  MemoryCopyChange,
  MemoryMemberChange,
  MemoryPlaceChange,
  MemoryRequestChange,
} from "../../canon/permission-requests-memory.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { CopyPlan } from "../copy.js";
import { describeMemberTarget, type MemberTarget } from "../member-facts.js";
import { addableProvider } from "../registry.js";
import type { SpaceHeld, SpaceLevel } from "../space-facts.js";
import type { AddableProvider, MemoryMeter, MembersPart } from "../types.js";
import { accountAccess } from "./open.js";
import { setMemoryAccountPlace } from "./service.js";
import { readStoredMemoryAccount, type StoredMemoryAccount } from "./store.js";
import { hostOf } from "./views.js";

const METER_WORDS: Readonly<Record<MemoryMeter, string>> = {
  search: "searches",
  read: "reads",
  save: "saves",
  index: "indexing",
  sleep: "sleep",
  storage: "storage",
};

function list(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Where the account's memories are kept, as a card names the destination. */
function keptAt(provider: AddableProvider, account: StoredMemoryAccount): string {
  return provider.added.selfRun ? `your ${provider.name} server at ${hostOf(account.url)}` : provider.name;
}

/** The card for using an account automatically: what it is then used for, how it bills and what leaves. */
export function memoryPlaceChange(
  account: StoredMemoryAccount,
  provider: AddableProvider,
  connected: number,
): MemoryPlaceChange {
  const noun = connected === 1 ? provider.spaces.noun.one : provider.spaces.noun.many;
  const meters = provider.declares.meters.map((meter) => METER_WORDS[meter]);
  const uses =
    connected === 0
      ? `The ${provider.spaces.noun.many} you connect from it are then searched in every search of the projects they are connected to, and offered for saves where connected as Use and update.`
      : `Its ${connected} connected ${noun} are then searched in every search of the projects they are connected to, and offered for saves where connected as Use and update.`;
  const counts = meters.length > 0 ? ` ${provider.name} counts ${list(meters)} on its bill, in its own units.` : "";
  return {
    kind: "memory",
    action: "place",
    account: account.id,
    label: account.name,
    phrase: provider.added.bills,
    uses,
    sends: `The words of each such search, and each note saved there, leave this instance for ${keptAt(provider, account)}.${counts}`,
  };
}

/** The card for giving a level, or raising one: who, the level, and who pays for what they do there. */
export function memoryMemberChange(input: {
  account: StoredMemoryAccount;
  provider: AddableProvider;
  space: string;
  spaceLabel: string;
  target: MemberTarget;
  level: SpaceLevel;
  held?: SpaceHeld;
}): MemoryMemberChange {
  const counts = input.provider.declares.meters.map((meter) => METER_WORDS[meter]);
  const what = counts.length > 0 ? `: their ${list(counts)}` : "";
  return {
    kind: "memory",
    action: "member",
    account: input.account.id,
    space: input.space,
    spaceLabel: input.spaceLabel,
    target: input.target,
    who: describeMemberTarget(input.target),
    level: input.level,
    pays:
      input.held?.payer === "you"
        ? `Your organisation owns the space, so it pays for what they do in it${what}.`
        : `The space's owner pays for what they do in it${what}; ${input.provider.name} did not say whether that is your organisation.`,
  };
}

/** The card for copying a Memory Space to a provider: the files, their size, what leaves and what is counted. */
export function memoryCopyChange(input: {
  account: StoredMemoryAccount;
  provider: AddableProvider;
  plan: CopyPlan;
  target?: string;
  projects: string[];
  everyProject: boolean;
}): MemoryCopyChange {
  const counts = input.provider.declares.meters.map((meter) => METER_WORDS[meter]);
  const counted =
    counts.length > 0
      ? ` ${input.provider.name} counts the indexing of each file now, and ${list(counts)} afterwards.`
      : "";
  return {
    kind: "memory",
    action: "copy",
    account: input.account.id,
    space: input.plan.space,
    spaceLabel: input.plan.title,
    to: input.provider.name,
    ...(input.target ? { target: input.target } : {}),
    files: input.plan.files,
    bytes: input.plan.bytes,
    sends: `The files leave this instance for ${keptAt(input.provider, input.account)}, each with stored secrets masked; the original stays as it is. The ${input.target ? "space" : "new space"} is then connected to ${input.everyProject ? "every project" : input.projects.length === 1 ? "1 project" : `${input.projects.length} projects`} and used by itself.${counted}`,
    projects: input.projects,
    everyProject: input.everyProject,
  };
}

/** The account's provider's member operations, or the refusal that says it shares nothing itself. */
export function membersOf(account: StoredMemoryAccount): { provider: AddableProvider; members: MembersPart } {
  const provider = addableProvider(account.provider);
  if (!provider?.members) {
    throw new FoldSourcesError(
      "provider_shares_nothing",
      `${provider?.name ?? "That provider"} does not share its spaces itself, so a space there has no members to give.`,
    );
  }
  return { provider, members: provider.members };
}

/** Writes what an approved card asked for, as the page writes it, or says why nothing was changed. `sessionKey`
 *  is the chat that raised the card: a copy reports its end there. */
export async function applyMemoryRequest(
  change: MemoryRequestChange,
  asked: { sessionKey?: string } = {},
): Promise<void> {
  const account = readStoredMemoryAccount(change.account);
  const provider = account ? addableProvider(account.provider) : null;
  if (!account || !provider) {
    const named = change.action === "place" ? change.label : change.account;
    throw new Error(`Nothing was changed: the memory account ${named} is no longer connected.`);
  }
  if (change.action === "copy") {
    // Started and kept, not run to the end: the operator's Allow returns while the copy runs, copy_status follows
    // it, and its end is reported into the chat that asked.
    const { startCopy } = await import("../copy.js");
    await startCopy({
      space: change.space,
      account,
      ...(change.target ? { target: change.target } : {}),
      projects: change.projects,
      everyProject: change.everyProject,
      ...(asked.sessionKey ? { reportTo: asked.sessionKey } : {}),
    });
    return;
  }
  if (change.action === "member") {
    // The provider's own operation, with the account's key: it checks the holder may share the space.
    const { members } = membersOf(account);
    await members.set(accountAccess(account.id, account), change.space, change.target, change.level);
    return;
  }
  if (provider.added.bills !== change.phrase) {
    throw new Error(`Nothing was changed: ${change.label} changed since this was asked. Ask again.`);
  }
  // As the last step of adding the account writes it: used automatically, and the step answered.
  await setMemoryAccountPlace(account.id, "automatic", { confirm: true });
}
