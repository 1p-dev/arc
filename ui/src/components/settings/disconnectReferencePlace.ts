import { HARNESS_NAME } from "@/gateway/harnessPool";
import {
  DISCONNECT_GROUPS,
  type AccountDependentGroup,
  type DisconnectGroup,
} from "@/gateway/disconnectReferences";
import { providerDisplayName } from "@/lib/provider-display";
import { OTHER_USES_TABS, ROUTING_BASE_PATH, type OtherUsesTab } from "@/components/settings/routing-tabs";
import { VOICE_SERVICES_PATH } from "@/components/voice-page/voice-page-tabs";
import { harnessLabel, harnessPath } from "@/pages/admin/harnesses/model";

/**
 * A routing reference in the disconnect confirm, in the words its page uses and linked to that page. The runtime names
 * routing places by their store key (`runtime/src/agents/routing/store.ts`: `routing setting default`, `routing
 * setting harnessPool:<harness>`, `routing list <id>`, `routing rule <id>`); Frank saw those raw on mai (7 Dec 2026).
 * Links come from the `web-ui-pages` routes: the default order is on Chat & Rules (`/admin/routing`), lists and rules
 * in its Advanced Routing section (`?section=rules`), and a harness's accounts on `/admin/harnesses/<harness>`.
 */
export type ReferencePlace = { label: string; href?: string };

const RULES_PATH = `${ROUTING_BASE_PATH}?section=rules`;
const HARNESS_POOL_SETTING = /^routing setting harnessPool:(.+)$/u;
const ROUTING_LIST_OR_RULE = /^routing (list|rule) (.+)$/u;

/** A routing place in plain words with its page, or the runtime's own words (no link) for one this build doesn't know. */
export function routingPlaceOf(where: string): ReferencePlace {
  const text = where.trim();
  if (text === "routing setting default") return { label: "Default model order", href: ROUTING_BASE_PATH };
  const pool = HARNESS_POOL_SETTING.exec(text);
  if (pool?.[1]) {
    const harness = pool[1].trim().toLowerCase();
    return HARNESS_NAME.test(harness)
      ? { label: `${harnessLabel(harness)} coding harness accounts`, href: harnessPath(harness) }
      : { label: text };
  }
  const listOrRule = ROUTING_LIST_OR_RULE.exec(text);
  if (listOrRule?.[1] && listOrRule[2]) {
    return { label: `${listOrRule[1] === "list" ? "Model list" : "Routing rule"} “${listOrRule[2]}”`, href: RULES_PATH };
  }
  return { label: text };
}

const otherUse = (key: OtherUsesTab, noun: string): ReferencePlace => {
  const tab = OTHER_USES_TABS.find((t) => t.key === key);
  return tab ? { label: `${tab.label} ${noun}`, href: tab.path } : { label: `A ${noun} setting` };
};

/**
 * A 1p.json setting (`1p.json <path>`, `runtime/src/agents/providers/retarget/config.ts`) by what it does. The model
 * kinds use Routing & Models' own tab names and paths (`OTHER_USES_TABS`); the default model is on Chat & Rules. Any
 * other path reads as a short name built from its own words, never as "1p.json …".
 */
export function settingPlaceOf(where: string): ReferencePlace {
  const path = where.trim().replace(/^1p\.json\s+/u, "");
  if (/^agents\.defaults\.model(?:[.[]|$)/u.test(path)) return { label: "Default chat model", href: ROUTING_BASE_PATH };
  if (/^agents\.defaults\.imageGenerationModel(?:[.[]|$)/u.test(path)) return otherUse("images", "model");
  if (/^agents\.defaults\.imageModel(?:[.[]|$)/u.test(path)) return otherUse("vision", "model");
  if (/^tools\.web\.search\./u.test(path)) return otherUse("web-search", "provider");
  if (/^talk\.|(?:^|\.)(?:tts|voice)(?:[.[]|$)/iu.test(path)) return { label: "Voice setting", href: VOICE_SERVICES_PATH };
  if (/memorySearch|embedding/iu.test(path)) return otherUse("embeddings", "model");
  if (/^agents\.list\[\d+\]/u.test(path)) return { label: "An agent's own model" };
  const words = path
    .split(/[.[\]]+/u)
    .filter((part) => part && !/^\d+$/u.test(part))
    .filter((part) => !["agents", "defaults", "list", "primary", "fallbacks", "model", "models", "provider"].includes(part))
    .map((part) => part.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase());
  const noun = /provider$/u.test(path) ? "provider" : "model";
  if (words.length === 0) return { label: `A ${noun} setting` };
  const name = words.join(" ");
  return { label: `${name.charAt(0).toUpperCase()}${name.slice(1)} ${noun} setting` };
}

/** A place as either check names it: a disconnect's `references_left` or an account removal's `account_dependents_left`. */
type PlaceRef = { group: DisconnectGroup | AccountDependentGroup; where: string };

const AUTH_ORDER = /^(?:1p\.json\s+)?auth\.order\[(.+)\]$/u;
const ACCOUNT_POOL = /^account pool (.+?)(?: \(([^()]*)\))?$/u;

/**
 * The two places only an account removal names: a 1p.json `auth.order[<provider>]` list it would leave empty, and an
 * account pool (`account pool <name> (<id>)`) it would leave with no account.
 */
export function accountOnlyPlaceOf(ref: PlaceRef): ReferencePlace {
  const text = ref.where.trim();
  if (ref.group === "authOrder") {
    const provider = AUTH_ORDER.exec(text)?.[1]?.trim();
    return provider ? { label: `Account order for ${providerDisplayName(provider)}` } : { label: text };
  }
  const match = ACCOUNT_POOL.exec(text);
  const name = match?.[1];
  // The reason the runtime gives ("used by agent coder", "left empty; no agent, project or key uses it"); an old `(<id>)` is not one.
  const why = match?.[2] && /\s/u.test(match[2]) ? match[2] : undefined;
  return name ? { label: why ? `Account pool ${name}: ${why}` : `Account pool ${name}` } : { label: text };
}

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/iu;

/**
 * A harness agent (`harness agent <id> (<models>)`) linked to its page (`/agents/<name>`), and a cron job (`cron job
 * <name> (<models>)`) linked to Scheduled Jobs (`/cron`): the reference names the job, not its id, so its own page
 * can't be addressed.
 */
export function agentOrJobPlaceOf(ref: PlaceRef): ReferencePlace {
  const text = ref.where.trim();
  if (ref.group === "harnessAgents") {
    const id = /^harness agent (\S+)/u.exec(text)?.[1];
    return id && AGENT_ID.test(id) ? { label: `Harness agent ${id}`, href: `/agents/${id}` } : { label: text };
  }
  const name = /^cron job (.+?)(?: \([^()]*\))?$/u.exec(text)?.[1];
  return name ? { label: `Scheduled job “${name}”`, href: "/cron" } : { label: text };
}

/** Any non-chat place in plain words, linked where its page is known. */
export function referencePlaceOf(ref: PlaceRef): ReferencePlace {
  if (ref.group === "routing") return routingPlaceOf(ref.where);
  if (ref.group === "settings") return settingPlaceOf(ref.where);
  if (ref.group === "authOrder" || ref.group === "pools" || ref.group === "emptiedPools") return accountOnlyPlaceOf(ref);
  return agentOrJobPlaceOf(ref);
}

/**
 * At most `cap` places to name, taken in turn from each group (harness agents, cron jobs, chats, routing, settings) so
 * that six chats never hide the two routing places below them; shown in group order, each group in its own order. An
 * account removal passes its own group order (`ACCOUNT_NAMED_GROUPS`).
 */
export function pickNamedReferences<R extends PlaceRef>(
  references: readonly R[],
  cap: number,
  groups: readonly string[] = DISCONNECT_GROUPS,
): R[] {
  const byGroup = groups.map((group) => references.filter((ref) => ref.group === group));
  const taken = byGroup.map(() => 0);
  let left = Math.max(0, cap);
  while (left > 0) {
    let tookAny = false;
    for (let i = 0; i < byGroup.length && left > 0; i += 1) {
      const had = taken[i] ?? 0;
      if (had < (byGroup[i]?.length ?? 0)) {
        taken[i] = had + 1;
        left -= 1;
        tookAny = true;
      }
    }
    if (!tookAny) break;
  }
  return byGroup.flatMap((refs, i) => refs.slice(0, taken[i]));
}
