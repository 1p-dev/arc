/**
 * Canon fact: which model a provider refused for one kind of call (describing images, reading PDFs), and until when.
 *
 * Kept apart from chat's record (`routing_unavailable`): a provider may answer "not found" for an image on a model that
 * chats well, so a refusal here says nothing about chat. In memory and for a day, as the account's own record is
 * (`model-account-refusal.ts`): asking once more after a restart costs one call.
 */

import { resolveGlobalMap } from "../shared/global-singleton.js";
import { MODEL_ACCOUNT_REFUSAL_TTL_MS } from "./model-account-refusal.js";

/** The kinds that remember a refusal and ask the provider's next model. */
export const REFUSAL_KINDS = ["image-description", "pdf-reading"] as const;
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

export function isRefusalKind(kind: string): kind is RefusalKind {
  return (REFUSAL_KINDS as readonly string[]).includes(kind);
}

/** Expiry epoch ms, keyed by kind + provider/model. */
const refusals = resolveGlobalMap<string, number>(Symbol.for("player-one.canon.model-kind-refusal.v1"));

function refusalKey(kind: RefusalKind, modelKey: string): string {
  return `${kind}\0${modelKey.trim().toLowerCase()}`;
}

/** Note that the provider refused `modelKey` (`provider/model`) for this kind. Noting it again restarts the day. */
export function noteModelRefusedForKind(kind: RefusalKind, modelKey: string, now = Date.now()): void {
  refusals.set(refusalKey(kind, modelKey), now + MODEL_ACCOUNT_REFUSAL_TTL_MS);
}

export function isModelRefusedForKind(kind: RefusalKind, modelKey: string, now = Date.now()): boolean {
  const key = refusalKey(kind, modelKey);
  const until = refusals.get(key);
  if (until !== undefined && until <= now) {
    refusals.delete(key);
    return false;
  }
  return until !== undefined;
}

/** Tests: forget every note. */
export function clearModelKindRefusals(): void {
  refusals.clear();
}
