/**
 * The stop for a harness's request whose model Arc knows, but no account of the chat's pool or list serves: the lookup
 * calls that model unavailable (404), where the accounts are what is missing. Undefined, so that the lookup's own answer
 * stands, for a model Arc doesn't know (unless the session's own stands in for it), while an account could serve it,
 * while the model waits for the operator's yes, and for a chat held to one account.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { harnessSessionModelOfKey } from "../../seat-keys/harness-session-registry.js";
import { parseProtocolProxyModel } from "../protocol-proxy-endpoints.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import { knownModel } from "../protocol-proxy-registry.js";
import type { HarnessCaller } from "./caller.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";
import { type EndpointWire, noAccountStatus, stopForReader } from "./no-account-why.js";
import { accountsStandingFor, noneServesAnswer } from "./none-serves.js";
import { type HarnessPool, openHarnessPool } from "./pool.js";

export async function unservedModelStop(params: {
  error: unknown;
  caller: HarnessCaller | undefined;
  /** The model as the request named it. A bare id is one of the session's provider, else of Anthropic. */
  asked: string;
  wire: EndpointWire;
  effectivePool?: EffectiveHarnessPoolResult;
  cfg?: PlayerOneConfig;
}): Promise<ProtocolRequestError | undefined> {
  const { error, caller, wire, effectivePool, cfg } = params;
  if (!(error instanceof ProtocolRequestError) || error.status !== 404 || !caller?.harness) {
    return undefined;
  }
  const own = caller.named ?? harnessSessionModelOfKey(caller.keyId);
  const provider = own?.provider ?? "anthropic";
  const asked = parseProtocolProxyModel(params.asked);
  // A bare id Arc doesn't know is served as the session's own model, so that one's accounts are what is missing.
  const model = asked
    ? await knownModel(asked.provider, asked.model, cfg)
    : ((await knownModel(provider, params.asked, cfg)) ?? (own ? await knownModel(provider, own.id, cfg) : undefined));
  if (!model) {
    return undefined;
  }
  const withCfg = cfg ? { cfg } : {};
  let pool: HarnessPool;
  try {
    pool = openHarnessPool({
      apiKeyId: caller.keyId,
      provider: model.provider,
      modelId: model.id,
      caller,
      asksOnly: true,
      ...(effectivePool ? { effectivePool } : {}),
      ...withCfg,
    });
  } catch {
    // A stop of its own, about the account named for the chat.
    return undefined;
  }
  if (pool.modelWaits || pool.onlyAccount) {
    return undefined;
  }
  const standing = accountsStandingFor({ pool, model, ...withCfg });
  if (standing === "ready") {
    return undefined;
  }
  const status = noAccountStatus(wire, standing === "resting");
  const stop = new ProtocolRequestError(status, noneServesAnswer(model, pool, cfg));
  return stopForReader({ error: stop, pool, ...withCfg });
}
