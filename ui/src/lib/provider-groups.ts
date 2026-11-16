import type { RoutingKind } from "@/lib/provider-kinds";

/**
 * The groups the Add an account dialog sorts providers into, by what they are
 * for: the one table every surface reads, so the dialog's groups, the kind
 * pages' "Add an image provider" buttons and the group a page opens on can
 * never drift apart.
 *
 * A provider is in a group when a new account of it would serve one of the
 * group's `kinds` (the runtime's answer on each `providers.available` row,
 * `newAccount`); a provider can be in several. `opens` adds the kinds whose
 * page opens the dialog on this group without putting a provider in it: the
 * Image Models page's Vision lists are served by chat models, so they open on
 * Images rather than counting every chat provider as an image provider.
 *
 * Memory (Fold Community and Fold; private-repo plan
 * memory-space-providers) serves no routing kind: its cards are the memory
 * providers the runtime declares (`memory_accounts.list`, put in this group by
 * `add-account/catalogue.ts`). A group no card is in is not shown.
 */
const GROUPS = [
  {
    id: "chat",
    label: "Chat",
    noun: "a chat provider",
    blurb: "The models your agents think and chat with.",
    kinds: ["chat"],
    opens: [],
  },
  {
    id: "decisions",
    label: "Decisions",
    noun: "a decision provider",
    blurb: "Fast typed decisions for flows, watchers and triage.",
    kinds: ["judgement"],
    opens: [],
  },
  {
    id: "images",
    label: "Images",
    noun: "an image provider",
    blurb: "Making images. Describing them runs on chat models.",
    kinds: ["image-generation"],
    opens: ["image-description", "video-description", "pdf-reading"],
  },
  {
    id: "voice",
    label: "Voice",
    noun: "a voice provider",
    blurb: "Transcription, spoken replies and live calls.",
    kinds: ["transcription", "spoken-replies", "live-voice"],
    opens: [],
  },
  {
    id: "search",
    label: "Web search",
    noun: "a search provider",
    blurb: "Searching the web for your agents.",
    kinds: ["web-search"],
    opens: [],
  },
  {
    id: "embeddings",
    label: "Embeddings",
    noun: "an embedding provider",
    blurb: "The models that turn text into vectors, for searching by meaning.",
    kinds: ["embedding"],
    opens: [],
  },
  {
    id: "memory",
    label: "Memory",
    noun: "a memory provider",
    blurb: "Where agents keep and search what they remember.",
    kinds: [],
    opens: [],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  noun: string;
  /** One line under the group's title in the dialog. */
  blurb: string;
  kinds: readonly RoutingKind[];
  opens: readonly RoutingKind[];
}>;

export type ProviderGroupId = (typeof GROUPS)[number]["id"];

export interface ProviderGroup {
  id: ProviderGroupId;
  label: string;
  noun: string;
  blurb: string;
  kinds: readonly RoutingKind[];
  opens: readonly RoutingKind[];
}

export const PROVIDER_GROUPS: readonly ProviderGroup[] = GROUPS;

/** The chooser's "every provider" view, which is not a group of its own. */
export const ALL_PROVIDERS = "all";
export const ALL_PROVIDERS_LABEL = "All providers";
export const ALL_PROVIDERS_BLURB = "Connect a provider once and it serves everything it offers.";
export type ProviderGroupView = ProviderGroupId | typeof ALL_PROVIDERS;

export function providerGroup(id: ProviderGroupId): ProviderGroup {
  return PROVIDER_GROUPS.find((group) => group.id === id) ?? PROVIDER_GROUPS[0];
}

export function isProviderGroupId(value: unknown): value is ProviderGroupId {
  return typeof value === "string" && PROVIDER_GROUPS.some((group) => group.id === value);
}

/** One thing a provider or an account can do: a group it serves, and which of the group's kinds it serves. */
export interface ProviderCapability {
  id: ProviderGroupId;
  label: string;
  kinds: RoutingKind[];
}

/**
 * What a provider or an account can do, as the groups' words in the table's
 * order, given the kinds it serves (a new account's `newAccount` preview, or a
 * stored account's Used for answer). The capability chips on the cards, beside
 * the connect form and on an account's details all read this.
 */
export function capabilitiesOf(kinds: readonly RoutingKind[]): ProviderCapability[] {
  const served = new Set<RoutingKind>(kinds);
  return PROVIDER_GROUPS.flatMap((group) => {
    const own = group.kinds.filter((kind) => served.has(kind));
    return own.length > 0 ? [{ id: group.id, label: group.label, kinds: own }] : [];
  });
}

/** The groups a provider is in, in the table's order, given the kinds a new account of it would serve. */
export function groupsServing(kinds: readonly RoutingKind[]): ProviderGroupId[] {
  return capabilitiesOf(kinds).map((capability) => capability.id);
}

/** The group a kind's page opens the dialog on: the group that serves the kind, else the one it opens. */
export function groupForKind(kind: RoutingKind): ProviderGroupId {
  // A call's own lists are its accounts' Live calls use (the runtime's `accountUseOf`): they open Voice.
  if (kind === "call-listening" || kind === "realtime") return groupForKind("live-voice");
  const serving = PROVIDER_GROUPS.find((group) => group.kinds.includes(kind));
  const opening = PROVIDER_GROUPS.find((group) => group.opens.includes(kind));
  return (serving ?? opening ?? PROVIDER_GROUPS[0]).id;
}

/** The kinds that put a provider in a group, for the last step to show first once it is added from that group. */
export function kindsOfGroup(id: ProviderGroupId): readonly RoutingKind[] {
  const group = providerGroup(id);
  return [...group.kinds, ...group.opens];
}

/** The button a kind's page draws under its list: "Add an image provider". */
export function addProviderLabel(id: ProviderGroupId): string {
  return `Add ${providerGroup(id).noun}`;
}

/** A view's title and its line, the all-providers view included. */
export function groupViewWords(view: ProviderGroupView): { label: string; blurb: string } {
  return view === ALL_PROVIDERS ? { label: ALL_PROVIDERS_LABEL, blurb: ALL_PROVIDERS_BLURB } : providerGroup(view);
}
