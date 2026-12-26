/**
 * The stop for a request whose model the endpoint could serve with no account at all, when its routing entry names one:
 * the entry's only account is signed out, say. It names the entry, where "unavailable" alone would send the person to
 * the wrong fix. Undefined while that account could serve or only rests, when the model itself is what is gone, and for
 * a chat on a person's pick or on a model of its own.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { harnessSessionModelsOfKey } from "../../seat-keys/harness-session-registry.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { HarnessCaller } from "./caller.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";
import { modelIdOfEntry, NamedEntryStop } from "./entry-account.js";
import { openHarnessPool } from "./pool.js";

export function unservedEntryStop(params: {
  error: unknown;
  caller: HarnessCaller | undefined;
  /** The model as the request named it, with its provider or without. */
  asked: string;
  /** The session's own model was tried in the asked one's place. */
  triedOwn: boolean;
  /** What pays for the chat, as the request's first check read it. */
  effectivePool?: EffectiveHarnessPoolResult;
  cfg?: PlayerOneConfig;
}): NamedEntryStop | undefined {
  const { error, caller, asked, cfg } = params;
  if (!(error instanceof ProtocolRequestError) || error.status !== 404) {
    return undefined;
  }
  if (!caller?.harness || caller.picked || caller.named) {
    return undefined;
  }
  const models = harnessSessionModelsOfKey(caller.keyId);
  const entries = models?.entryAccounts ?? [];
  const entry =
    entries.find((candidate) => candidate.model === asked || modelIdOfEntry(candidate) === asked) ??
    (params.triedOwn ? entries.find(({ model }) => model === `${models?.provider}/${models?.main}`) : undefined);
  if (!entry?.profileId) {
    return undefined;
  }
  const pool = openHarnessPool({
    apiKeyId: caller.keyId,
    provider: entry.model.slice(0, entry.model.indexOf("/")),
    modelId: modelIdOfEntry(entry),
    caller,
    asksOnly: true,
    ...(params.effectivePool ? { effectivePool: params.effectivePool } : {}),
    ...(cfg ? { cfg } : {}),
  });
  return pool.entryUsable?.() ? undefined : new NamedEntryStop({ model: entry.model }, pool.entryProblem?.());
}
