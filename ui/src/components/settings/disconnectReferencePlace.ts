import { HARNESS_NAME } from "@/gateway/harnessPool";
import { DISCONNECT_GROUPS, type DisconnectReference } from "@/gateway/disconnectReferences";
import { ROUTING_BASE_PATH } from "@/components/settings/routing-tabs";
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

/**
 * At most `cap` places to name, taken in turn from each group (harness agents, cron jobs, chats, routing, settings) so
 * that six chats never hide the two routing places below them; shown in group order, each group in its own order.
 */
export function pickNamedReferences(references: readonly DisconnectReference[], cap: number): DisconnectReference[] {
  const byGroup = DISCONNECT_GROUPS.map((group) => references.filter((ref) => ref.group === group));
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
