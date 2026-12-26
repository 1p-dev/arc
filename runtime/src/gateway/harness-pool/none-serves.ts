/** What a harness's chat is told when none of the accounts that pay for it can serve, and whether waiting helps. */

import type { Api, Model } from "@earendil-works/pi-ai";
import { getActiveModelCooldown } from "../../agents/auth-profiles/model-cooldowns.js";
import { isVirtualConnectionUnreachable, virtualProfileServesModel } from "../../agents/auth-profiles/order.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { getKnownProvider } from "../../agents/providers/known-providers.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { carriesNonApiKeyCredential } from "../protocol-proxy-carried-credentials.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import { namedEntryStop } from "./entry-account.js";
import { noPoolSetFix, startAccountSourceWords } from "./no-account-text.js";
import { type EndpointWire, noAccountStatus, stopForReader } from "./no-account-why.js";
import { keptForPickAnswer } from "./only-when-picked-text.js";
import type { HarnessPool } from "./pool.js";
import { readPoolStanding } from "./standing.js";

/**
 * What a person reads in the harness's chat when no account can serve: the account pool that pays, the list of the
 * agent's own harness when the chat runs on another, or the harness's own list, which only an agent edits
 * (`harness_pools`). A harness that keeps one model for the session needs a new chat.
 */
function noAccountAnswer(provider: string, pool: HarnessPool): string {
  const models = `${providerConsumerLabel(provider)} models`;
  const { listOf } = pool;
  const harness = pool.caller?.harness;
  if (listOf && harness) {
    return `No account in ${startAccountSourceWords({ listOf }, harness)} can serve ${models} now. ${noPoolSetFix({ ownHarness: listOf, harness })}`;
  }
  const other =
    harnessDefinitionOf(harness)?.models.switchMidSession === false
      ? "start a new chat on another model"
      : "choose another model";
  return pool.walkOptions.poolId !== undefined
    ? `No account in this chat's account pool can serve ${models} now. Check that pool on Admin, Accounts & Pools, or ${other}.`
    : `No account in this harness's list can serve ${models} now. Ask your main assistant to add one that can, or ${other}.`;
}

/**
 * The sentence. One about an account used only when picked comes only where picking it would help: not for a sign-in the
 * endpoint can't carry to the model.
 */
export function noneServesAnswer(model: Model<Api>, pool: HarnessPool, cfg?: PlayerOneConfig): string {
  const pickHelps = pool.keptForPick && !(pool.keptSignInsOnly && !carriesNonApiKeyCredential(model, cfg));
  return pickHelps ? keptForPickAnswer(model.provider, pool.caller?.harness) : noAccountAnswer(model.provider, pool);
}

/**
 * How the pool's or list's accounts stand for the model: `none` can serve it until someone changes something, all that
 * could are `resting` or behind a router out of reach, or one is `ready`. A sign-in the endpoint can't carry to the
 * model, and an account the request isn't held to, could not. What can't be read counts as resting.
 */
export function accountsStandingFor(params: {
  pool: HarnessPool;
  model: Model<Api>;
  cfg?: PlayerOneConfig;
}): "none" | "resting" | "ready" {
  const { pool, model, cfg } = params;
  const { store } = pool;
  if (!store) {
    return "resting";
  }
  const { holdTo, holdWith, listed } = pool.walkOptions;
  const heldTo = holdTo === undefined ? undefined : new Set([holdTo, ...(holdWith ?? [])]);
  const now = Date.now();
  try {
    const takesSignIn = carriesNonApiKeyCredential(model, cfg);
    const { accounts } = readPoolStanding({
      store,
      provider: model.provider,
      ...(cfg ? { cfg } : {}),
      now,
      listed: (listed ?? []).filter((profileId) => heldTo === undefined || heldTo.has(profileId)),
    });
    const able = accounts.filter(
      ({ profileId }) =>
        (takesSignIn || store.profiles[profileId]?.type === "api_key") &&
        virtualProfileServesModel(store, profileId, model.id),
    );
    if (able.length === 0) {
      return "none";
    }
    const ready = able.some(
      ({ profileId, restingUntil }) =>
        restingUntil === undefined &&
        getActiveModelCooldown(store, profileId, model.id, now) === undefined &&
        !isVirtualConnectionUnreachable(store, profileId, now).unreachable,
    );
    return ready ? "ready" : "resting";
  } catch {
    return "resting";
  }
}

/**
 * The stop of a request for which no account was tried, on the routes that send it on as it came: Claude Code's own and
 * Codex's. A harness's chat reads why, as its reader may; an app's key bound to a pool, that its pool has none.
 * Undefined for a key with no pool, whose route has words of its own.
 */
export function noneTriedStop(params: {
  pool: HarnessPool;
  model: Model<Api>;
  wire: EndpointWire;
  cfg?: PlayerOneConfig;
}): ProtocolRequestError | undefined {
  const { pool, model, wire, cfg } = params;
  if (!pool.caller?.harness) {
    return pool.walkOptions.poolId === undefined || pool.caller
      ? undefined
      : new ProtocolRequestError(503, noneInKeysPool(model.provider));
  }
  const withCfg = cfg ? { cfg } : {};
  const status = noAccountStatus(wire, accountsStandingFor({ pool, model, ...withCfg }) !== "none");
  const none = new ProtocolRequestError(status, noneServesAnswer(model, pool, cfg));
  const stop = pool.keptForPick ? none : (namedEntryStop(pool, model.id) ?? none);
  return stopForReader({ error: stop, pool, ...withCfg });
}

/** What an app reads whose key is bound to a pool with no account for the provider. */
export const noneInKeysPool = (provider: string): string =>
  `No account in this API key's bound pool can serve ${getKnownProvider(normalizeProviderId(provider))?.displayName ?? provider} models now.`;
