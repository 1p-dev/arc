/**
 * Whether Arc holds an account to route a harness through its endpoint: this is what decides whether a harness the
 * gateway starts goes through Arc's endpoint (`acp/control-plane/harness-endpoint.ts`). It reads the harness's own
 * list (`list.ts`) for the provider its model comes from:
 *
 * - A plan account (one that cannot bill: a sign-in to a subscription, or a key on a plan), resting or not, always
 *   routes it. A harness's family's plan accounts are in its list by themselves, and they are the accounts Arc used to
 *   log the harness in with, so routing them changes how the harness reaches them and never who pays.
 * - A key that bills, which is in the list only with the operator's yes, routes it only for a model outside the
 *   harness's own family (OpenCode on any provider, Kimi Code on a Moonshot model, Codex on a Claude model):
 *   the operator chose that model for the harness and said yes to that key for it, and the harness's own login could
 *   not serve that model anyway. For its own family's model a harness is never moved from its own free login onto a
 *   bill by such a key: it serves a session that is already there, in the list's order.
 *
 * With none, the harness keeps its own login, exactly as before. The provider is the one the session's model comes
 * from: the model pinned on the session (a harness agent's own) when it names one, else the harness's rule's or its
 * family's. A harness with neither (OpenCode with no model and no rule) has no provider to route to.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessProviderOf } from "../../agents/harness-model.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { pluginFamilyReader, readHarnessPoolList } from "./list-store.js";
import { type HarnessFamilyReader, type HarnessListedAccount, usableListedAccounts } from "./list.js";
import { readHarnessPoolProviders } from "./providers.js";
import { harnessSessionProvider } from "./served-models.js";
import { readPoolStanding } from "./standing.js";

/** Whether Arc can route the harness: it can, it has no model to route, or no account in its list serves that model. */
export type HarnessRoutingAccount = "routes" | "no-model" | "no-account";

/** Throws when the routing table or the accounts cannot be read; the caller decides what that means. */
export function harnessPoolRoutingAccount(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  /** The model pinned on the session itself, whose provider it routes to when it names one. */
  pinned?: string;
  store?: AuthProfileStore;
  now?: number;
  readProviders?: (harness: string, cfg: PlayerOneConfig | undefined) => string[];
  readList?: (harness: string, store: AuthProfileStore, cfg: PlayerOneConfig | undefined) => HarnessListedAccount[];
  familyHarnessesOf?: HarnessFamilyReader;
}): HarnessRoutingAccount {
  const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  const now = params.now ?? Date.now();
  // The provider the harness's own model comes from: its rule's first, else the harness's own. It is the one a harness
  // that names its model bare is served from (`model-id.ts`), so the route and the walk read the same pool.
  const provider = harnessSessionProvider(
    params.harness,
    params.cfg,
    params.pinned,
    params.readProviders ?? readHarnessPoolProviders,
  );
  if (!provider) {
    return "no-model";
  }
  const list = (
    params.readList ?? ((harness, s, cfg) => readHarnessPoolList({ harness, store: s, ...(cfg ? { cfg } : {}) }))
  )(params.harness, store, params.cfg);
  // A listed entry that bills is usable only with the operator's yes for it as it bills now (`needsOk` is left out).
  const listed = usableListedAccounts(list, provider);
  // The harness's own provider is its family whatever its plugin answers: a plugin that cannot be read names no family,
  // and that must not let a key that bills start Claude Code or Codex on their own family's model. A harness with no
  // sign-in of its own in Arc (GitHub Copilot CLI, Gemini CLI) has no free login to keep, so an account that bills and
  // is in its list with the operator's yes routes it on its own family's model too (lane O, 22 Nov 2026).
  const keepsOwnLogin = harnessDefinitionOf(params.harness)?.login.kind !== "none";
  const ownFamily =
    keepsOwnLogin &&
    (harnessProviderOf(params.harness) === provider ||
      (params.familyHarnessesOf ?? pluginFamilyReader(params.cfg))(provider).includes(params.harness));
  return readPoolStanding({ store, provider, cfg: params.cfg, now, listed }).accounts.some(
    (account) => !account.canBill || !ownFamily,
  )
    ? "routes"
    : "no-account";
}
