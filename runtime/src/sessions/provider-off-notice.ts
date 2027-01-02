/**
 * What a chat remembers and says when a switched-off provider changes what answers it.
 *
 * Auto's model on a switched-off provider: another model answers, and the chat says so once (its row keeps which model
 * answered for which). The mark goes when Auto's model serves again, so a later switch is told again. An account Arc
 * placed the chat on, behind a router that is switched off: the chat goes to another account and says that once.
 */

import { PROVIDER_SWITCHED_OFF_CODE } from "../agents/model-fallback.types.js";
import { formatSelectedModelDisplacementReason } from "../canon/displacement.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("model-router");

type Told = Pick<SessionEntry, "fallbackNoticeSelectedModel" | "fallbackNoticeActiveModel" | "fallbackNoticeReason">;

/** The models the chat's row says it was told about, as `provider/model`. */
export function toldWayRound(entry: Told | undefined): { from?: string; to?: string } {
  return {
    ...(entry?.fallbackNoticeSelectedModel ? { from: entry.fallbackNoticeSelectedModel } : {}),
    ...(entry?.fallbackNoticeActiveModel ? { to: entry.fallbackNoticeActiveModel } : {}),
  };
}

export function wasToldWayRound(entry: Told | undefined, from: string, to: string): boolean {
  const told = toldWayRound(entry);
  return told.from === from && told.to === to;
}

/** The row's fields once the chat was told that `to` answers for `from`. */
export function wayRoundTold(from: string, to: string): Told {
  return {
    fallbackNoticeSelectedModel: from,
    fallbackNoticeActiveModel: to,
    fallbackNoticeReason: formatSelectedModelDisplacementReason({
      steps: [{ ref: from, outcome: "skipped", reason: "provider_switched_off" }],
      chosenRef: from,
      now: Date.now(),
    }),
  };
}

/**
 * After a turn on Auto's model: keeps that the chat was told another model answered for it, or drops the mark once its
 * own model answers, so a later switch is told anew.
 */
export async function settleAutoWayRound(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
  asked: string;
  served: string;
  attempts: ReadonlyArray<{ code?: string }>;
}): Promise<void> {
  const { entry, asked, served } = params;
  const wentRound = served !== asked && params.attempts[0]?.code === PROVIDER_SWITCHED_OFF_CODE;
  const cameBack = served === asked && toldWayRound(entry).from === asked;
  if (!entry || !(wentRound ? !wasToldWayRound(entry, asked, served) : cameBack)) {
    return;
  }
  const fields: Told = wentRound
    ? wayRoundTold(asked, served)
    : { fallbackNoticeSelectedModel: undefined, fallbackNoticeActiveModel: undefined, fallbackNoticeReason: undefined };
  Object.assign(entry, fields);
  const { storePath, sessionKey } = params;
  if (!storePath || !sessionKey) {
    return;
  }
  try {
    const { updateSessionStoreEntry } = await import("../config/sessions/store.js");
    await updateSessionStoreEntry({ storePath, sessionKey, update: async () => fields });
  } catch (err) {
    log.warn(`evt=auto_way_round_not_saved session=${sessionKey} error=${err instanceof Error ? err.name : "Error"}`);
  }
}

/** Marks the chat's row: it left its account because the router is off. Shown once, by the account-only notice. */
export function noteRouterOffMove(
  entry: SessionEntry,
  params: { router: string; provider: string; modelId?: string },
): void {
  const model = [params.provider, params.modelId].filter(Boolean).join("/");
  entry.repinNotice = {
    oldModel: model,
    newModel: model,
    reason: `The router this chat's account is behind, "${params.router}", is switched off, so another account now answers`,
    at: Date.now(),
    accountOnly: true,
  };
}
