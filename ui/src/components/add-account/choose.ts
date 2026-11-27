import {
  ALL_PROVIDERS,
  PROVIDER_GROUPS,
  providerGroup,
  type ProviderGroupId,
  type ProviderGroupView,
} from "@/lib/provider-groups";
import { ROUTING_KIND_LABELS } from "@/lib/provider-kinds";
import { CUSTOM_CHOICE_ID, connectLabelOf, type ProviderChoice } from "./catalogue";

/**
 * What the chooser shows for a search and a group, as pure functions: which
 * cards match, which are recommended, their order, and how many each group
 * holds. The dialog draws what these return.
 *
 * A search reads a card's name, description, provider id, way of connecting and
 * what it serves (its groups and kinds in the pages' words), so "voice",
 * "transcription", "key" and "claude" all find what a person means. Every word
 * typed must appear, in any order, ignoring case and accents.
 *
 * Recommended: a card whose new account bills inside a plan (the runtime's
 * "In your plan") and serves what the group is for, chat in the all-providers
 * view: the subscriptions, which cost far less than a key for the same models.
 * A connected one stays there with its Connected tag, so signing in does not
 * move the card a person just used.
 */

function fold(text: string): string {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

const METHOD_WORDS: Readonly<Record<ProviderChoice["method"], string>> = {
  "sign-in": "subscription plan login",
  key: "api key token",
  endpoint: "custom url address base openai compatible ollama local self-hosted",
  assistant: "subscription plan sign in chat assistant",
};

function haystack(choice: ProviderChoice): string {
  return fold(
    [
      choice.name,
      choice.description,
      choice.id,
      connectLabelOf(choice),
      METHOD_WORDS[choice.method],
      ...choice.groups.map((id) => providerGroup(id).label),
      ...choice.serves.map((kind) => ROUTING_KIND_LABELS[kind]),
    ].join(" "),
  );
}

export function matchesQuery(choice: ProviderChoice, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = haystack(choice);
  return words.every((word) => text.includes(word));
}

export function inGroup(choice: ProviderChoice, group: ProviderGroupView): boolean {
  return group === ALL_PROVIDERS || choice.groups.includes(group);
}

export function isRecommended(choice: ProviderChoice, group: ProviderGroupView): boolean {
  if (choice.phrase !== "in_your_plan") return false;
  // A plan set up in a chat (Google Antigravity) serves no kind of Arc's, only its own agents; it is a subscription
  // all the same, so it sits with them in the all-providers view.
  if (group === ALL_PROVIDERS && choice.method === "assistant") return true;
  return group === ALL_PROVIDERS ? choice.serves.includes("chat") : choice.groups.includes(group);
}

export interface ArrangedChoices {
  recommended: ProviderChoice[];
  others: ProviderChoice[];
}

/**
 * The cards for a group and a search: the recommended first, in the catalogue's
 * order (the subscriptions are written first there), then the rest by name with
 * the custom endpoint last, since it is the way in for anything not listed.
 */
export function arrangeChoices(
  choices: readonly ProviderChoice[],
  view: { group: ProviderGroupView; query: string },
): ArrangedChoices {
  const shown = choices.filter((choice) => inGroup(choice, view.group) && matchesQuery(choice, view.query));
  const recommended = shown.filter((choice) => isRecommended(choice, view.group));
  const others = shown
    .filter((choice) => !recommended.includes(choice))
    .sort((a, b) => {
      if (a.id === CUSTOM_CHOICE_ID || b.id === CUSTOM_CHOICE_ID) return a.id === CUSTOM_CHOICE_ID ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  return { recommended, others };
}

/** How many cards each group holds for a search, the all-providers view included. */
export function groupCounts(choices: readonly ProviderChoice[], query: string): Record<ProviderGroupView, number> {
  const matching = choices.filter((choice) => matchesQuery(choice, query));
  const counts = { [ALL_PROVIDERS]: matching.length } as Record<ProviderGroupView, number>;
  for (const group of PROVIDER_GROUPS) {
    counts[group.id] = matching.filter((choice) => choice.groups.includes(group.id)).length;
  }
  return counts;
}

/**
 * The groups the chooser offers: those any card is in, in the table's order. A
 * group no provider serves yet (Memory, until its providers come) is left out,
 * and so is one only the opener asked for, which the dialog shows only while it
 * is chosen.
 */
export function offeredGroups(choices: readonly ProviderChoice[], chosen?: ProviderGroupView): ProviderGroupId[] {
  return PROVIDER_GROUPS.filter(
    (group) => group.id === chosen || choices.some((choice) => choice.groups.includes(group.id)),
  ).map((group) => group.id);
}
