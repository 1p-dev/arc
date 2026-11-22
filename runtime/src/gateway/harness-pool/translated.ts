/**
 * A harness's key on a route that translates its request (chat completions, the Responses route for a provider with no
 * forward of its own, `/proxy/anthropic-any`) is served from its harness's own list too (`list.ts`): the account the
 * model's resolution found when the list holds it, else the list's first that can serve, as the walk chooses
 * (`protocol-proxy-account-walk.ts`), and never one from outside it, the environment's key included. Any other key is
 * served as it resolved.
 *
 * These routes make one attempt, with no walk on to the next account; the forwarding routes are where a harness's pool
 * walks, rests and waits. What this adds is only the boundary: a key that bills and is not in the list, with the
 * operator's yes, never serves a harness here either.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { prepareProviderDispatch } from "../../agents/providers/provider-dispatch-prepare.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createAccountWalk } from "../protocol-proxy-account-walk.js";
import { carriesNonApiKeyCredential } from "../protocol-proxy-carried-credentials.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import { openHarnessPool, type HarnessPool } from "./pool.js";

export async function servedFromHarnessList(params: {
  resolved: ProtocolProxyModel;
  apiKeyId: string | undefined;
  cfg?: PlayerOneConfig;
  /** The pool already opened for the resolved model's provider, when the route has one. */
  pool?: HarnessPool;
}): Promise<ProtocolProxyModel> {
  const { resolved, cfg } = params;
  const pool = params.pool ?? openHarnessPool({ apiKeyId: params.apiKeyId, provider: resolved.model.provider, cfg });
  const listed = pool.walkOptions.listed;
  if (!listed || (resolved.profileId !== undefined && listed.includes(resolved.profileId))) {
    return resolved;
  }
  const walk = createAccountWalk({
    provider: resolved.model.provider,
    // The account the list chooses is sent with this row: a sign-in only where it may (sign-in-destination.ts).
    model: resolved.model,
    ...(cfg ? { cfg } : {}),
    ...(pool.store ? { store: pool.store } : {}),
    ...pool.walkOptions,
    apiKeyOnly: !carriesNonApiKeyCredential(resolved.model, cfg),
  });
  const account = await walk.next();
  if (!account?.profileId) {
    throw new ProtocolRequestError(
      503,
      `No account in this harness's list can serve ${resolved.model.provider} models now. Add one on Admin, Harnesses.`,
    );
  }
  // What the provider needs read for the account the list chose, as resolution read it for the one it found (GitHub
  // Copilot: that account's API host; re-review of lane O, E).
  try {
    await prepareProviderDispatch({
      provider: resolved.model.provider,
      apiKey: account.apiKey, // secret-scan-ok -- the walk's credential, read for its host, never logged
      profileId: account.profileId,
      agentDir: resolvePlayerOneCodingAgentDir(),
    });
  } catch {
    throw new ProtocolRequestError(
      503,
      `The ${resolved.model.provider} account this harness's list chose was refused by the provider. Connect it again on Admin, Accounts.`,
    );
  }
  return { ...resolved, apiKey: account.apiKey, profileId: account.profileId }; // secret-scan-ok -- the walk's credential going into the call, never logged
}
