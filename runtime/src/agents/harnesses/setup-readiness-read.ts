/**
 * Gathers what `decideHarnessReadiness` decides on: which harness agent to check, and, for one on Arc's account, the
 * runtime's own route decision for its model and the harness's list as the Admin Harnesses page reads it. Effects come
 * in through deps, so the decision tests with plain facts.
 */

import { BILLING_PHRASE_LABELS, type BillingPhrase, isBillingPhrase } from "../../canon/billing-phrase.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { ArcAccountFacts, HarnessReadinessFacts, ReadinessAddable, ReadinessListed } from "./setup-readiness.js";

/** One row of `harnesses.pool.get`'s `list` or `addable`, as far as the check reads it. */
export type HarnessPoolRow = {
  profileId: string;
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  state?: ReadinessListed["state"];
};

export type HarnessPoolRead = {
  list?: HarnessPoolRow[];
  addable?: HarnessPoolRow[];
  poolUnreadable?: true;
  storedSettings?: { state: "ok" | "damaged" | "unavailable" };
};

export type HarnessReadinessDeps = {
  config: () => PlayerOneConfig;
  /** Whether `acp.allowedAgents` lets the harness run (`harness-permissions/policy.ts`). */
  allowed: (cfg: PlayerOneConfig, harness: string) => boolean;
  agentRow: (agentId: string) => AgentHarnessRow | undefined;
  agentRows: () => AgentHarnessRow[];
  routingAccount: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    pinned?: string;
    pinnedNotByPerson?: boolean;
  }) => Promise<HarnessRoutingAccount>;
  servedModels: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    pinned?: string;
    pinnedNotByPerson?: boolean;
  }) => Promise<HarnessEndpointModels>;
  /** The harness's list and the accounts that could go in, as the Admin Harnesses page reads them. */
  poolView: (harness: string) => Promise<HarnessPoolRead>;
  /** Whether this installation offers a sign-in flow for a provider (`setup-options.ts`). */
  providerHasSignIn?: (provider: string, cfg: PlayerOneConfig) => boolean;
};

/**
 * The harness agent to check: the one named, else the one with the harness's own id (the seeded `claude` and
 * `codex`), else the first made on the harness.
 */
export function pickHarnessAgent(
  harness: HarnessDefinition,
  agentId: string | undefined,
  deps: Pick<HarnessReadinessDeps, "agentRow" | "agentRows">,
): HarnessReadinessFacts["agent"] {
  const onHarness = (row: AgentHarnessRow | undefined) => (row?.harness === harness.id ? row : undefined);
  if (agentId) {
    const row = onHarness(deps.agentRow(agentId));
    return row ? { row } : { missing: agentId };
  }
  const row = onHarness(deps.agentRow(harness.id)) ?? deps.agentRows().find((one) => one.harness === harness.id);
  return row ? { row } : { missing: undefined };
}

const bills = (phrase: BillingPhrase) => (isBillingPhrase(phrase) ? BILLING_PHRASE_LABELS[phrase] : String(phrase));

function account(row: HarnessPoolRow): ReadinessAddable {
  return {
    profileId: row.profileId,
    provider: row.provider,
    ...(row.label ? { label: row.label } : {}),
    bills: bills(row.phrase),
    canBill: row.canBill,
  };
}

/**
 * What failed, by name alone: an errno code (`EBUSY`) or the error's class, never its message, which can carry a path or
 * a provider's words, and bounded, since it goes to the agent (security review of lane R, L6).
 */
function unreadableName(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/u.test(code)) {
    return code;
  }
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z][A-Za-z0-9]{0,40}$/u.test(name) ? name : "Error";
}

/** Arc's account as a start of the agent would read it now; `unreadable` when the accounts cannot be read. */
export async function readArcAccountFacts(
  harness: HarnessDefinition,
  row: AgentHarnessRow | undefined,
  deps: HarnessReadinessDeps,
): Promise<ArcAccountFacts | { unreadable: string }> {
  try {
    const cfg = deps.config();
    const pinned = row?.model
      ? { pinned: row.model, ...(row.modelSetBy === "operator" ? {} : { pinnedNotByPerson: true }) }
      : {};
    const [route, models, view] = await Promise.all([
      deps.routingAccount({ harness: harness.id, cfg, ...pinned }),
      deps.servedModels({ harness: harness.id, cfg, ...pinned }),
      deps.poolView(harness.id),
    ]);
    if (view.poolUnreadable) {
      return { unreadable: "pool_unreadable" };
    }
    if (view.storedSettings?.state === "damaged" || view.storedSettings?.state === "unavailable") {
      return { unreadable: `harness_settings_${view.storedSettings.state}` };
    }
    return {
      route,
      ...(models.provider ? { provider: models.provider } : {}),
      ...(models.main ? { model: `${models.provider}/${models.main}` } : {}),
      served: models.served.map((model) => `${models.provider}/${model.id}`),
      listed: (view.list ?? []).map((one) => ({ ...account(one), state: one.state ?? "ready" })),
      addable: (view.addable ?? []).map(account),
    };
  } catch (error) {
    return { unreadable: unreadableName(error) };
  }
}
