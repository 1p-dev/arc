/**
 * Why no account serves a harness's running chat when the reason is its pool as a whole, not the accounts in it, who may
 * read any such reason, and the status it is sent with. The endpoint's first check stops such a request
 * (`api-key-policy.ts`), before the model lookup would call it a model that is unavailable. In each of these states the
 * pool gives no account for any provider (`pool.ts`), so none that could be served is stopped.
 */

import { OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "../../agents/outside-turn-text.js";
import { isAccountPoolListUnreadable } from "../../agents/routing/pools-store.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { accountPoolListUnread, CHAT_PAYER_UNREAD } from "../../canon/account-pools-unreadable.js";
import { harnessDisplayName, isEndpointRoutedHarness, isHarnessId } from "../../canon/harnesses/index.js";
import { POOL_HARNESS_NOT_ALLOWED_FIX } from "../../canon/harnesses/pool-not-allowed.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import { checkPoolAllowsHarness } from "./allowed-harnesses.js";
import type { HarnessCaller } from "./caller.js";
import { agentRowHarnessOf, type EffectiveHarnessPoolResult } from "./effective-pool.js";
import { isSessionTurnOutside } from "./key-turn-context.js";
import { ModelWaitsForYesError } from "./model-yes.js";
import type { HarnessPool } from "./pool.js";
import { harnessSettingsFaultWords } from "./settings-fault.js";
import { LeftAccountStop } from "./yes-elsewhere.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** What a person who may not see the accounts reads in place of every reason: whether waiting helps, and nothing else. */
const NO_REASON_MAY_PASS = `${OUTSIDE_TURN_NO_ANSWER_MESSAGE} Try again later.`;
const NO_REASON_STAYS = `${OUTSIDE_TURN_NO_ANSWER_MESSAGE} Please contact the person who runs it.`;

type PoolOfChat = Exclude<EffectiveHarnessPoolResult, { unreadable: true } | { source: "legacy" }>;
type ChatOfPool = { harness: string; ordinaryAgent: boolean; agentId?: string };

/** The harness the chat's agent is set up on, whose pool pays; undefined when its row can't be read. */
function ownHarnessOf({ agentId, harness }: ChatOfPool): string | undefined {
  try {
    return agentRowHarnessOf(agentId) || harness;
  } catch {
    return undefined;
  }
}

/** The one way on that works where the deleted pool was set; none when that place isn't known. */
function wayOnFromDeletedPool(source: PoolOfChat["source"], chat: ChatOfPool): string | undefined {
  // Only an ordinary agent's open chat can be given another pool.
  if (chat.ordinaryAgent) {
    return "Pick another pool for this chat.";
  }
  if (source === "project") {
    return "Open this chat's project, choose its pools again under Account pools and save.";
  }
  if (source === "session") {
    return "Start a new chat.";
  }
  const own = ownHarnessOf(chat);
  if (!own) {
    return undefined;
  }
  // A harness with its own sign-in has no pool to choose, in its agent's settings or on Admin, Harnesses.
  if (!isEndpointRoutedHarness(own)) {
    return `In a new chat, choose Arc under Run on, pick another pool beside the model, then choose ${harnessDisplayName(chat.harness)}.`;
  }
  return source === "agent"
    ? "Choose another one in the agent's settings (Account pool)."
    : `Choose another one for ${harnessDisplayName(own)} on Admin, Harnesses.`;
}

/** Why the chat's pool lets none of its accounts serve: it can't be looked up, is deleted, or has Chat switched off. */
function poolServesNoneWhy(effective: PoolOfChat, chat: ChatOfPool): string | undefined {
  if (effective.storeUnavailable) {
    return CHAT_PAYER_UNREAD;
  }
  if (effective.poolMissing) {
    const wayOn = wayOnFromDeletedPool(effective.source, chat);
    return `This chat's account pool no longer exists, so nothing was sent.${wayOn ? ` ${wayOn}` : ""}`;
  }
  return effective.pool.disabledKinds?.chat === true
    ? `Chat is switched off for account pool "${effective.pool.name}": switch it on in the pool's Advanced section (Admin, Accounts & Pools), or choose another pool.`
    : undefined;
}

export type PoolStop = {
  state: "unread" | "deleted" | "chat-off" | "not-allowed" | "damaged-setting" | "damaged-list";
  why: string;
  /** Over by itself, so a request may be sent again. */
  mayPass?: true;
};

/** Why the chat's pool as a whole gives no account, for any provider; undefined when its accounts decide. */
export function poolStopOf(effective: EffectiveHarnessPoolResult, chat: ChatOfPool): PoolStop | undefined {
  if (effective.unreadable) {
    const { settings } = effective;
    const fault = settings && harnessSettingsFaultWords(settings.harness, settings.fault);
    const why = fault ? `${fault.why}. ${fault.fix}` : CHAT_PAYER_UNREAD;
    // Damaged settings stay so until someone resets them.
    return { state: "unread", why, ...(settings?.fault === "damaged" ? {} : { mayPass: true as const }) };
  }
  if (effective.source === "legacy") {
    return undefined;
  }
  const allowance = isHarnessId(chat.harness) ? checkPoolAllowsHarness(effective, chat.harness) : { ok: true as const };
  if (!allowance.ok) {
    const state = allowance.code === "pool_harness_not_allowed" ? "not-allowed" : "damaged-setting";
    return { state, why: `${allowance.error.replace(/ Nothing was started\.$/u, "")} ${POOL_HARNESS_NOT_ALLOWED_FIX}` };
  }
  const why = poolServesNoneWhy(effective, chat);
  if (why) {
    return effective.storeUnavailable
      ? { state: "unread", why, mayPass: true }
      : { state: effective.poolMissing ? "deleted" : "chat-off", why };
  }
  // A damaged list may still give some of its accounts: those serve.
  const { pool, poolId } = effective;
  if (pool.accountOrder.length > 0 || !isAccountPoolListUnreadable(poolId)) {
    return undefined;
  }
  const unread = accountPoolListUnread(pool.name);
  return { state: "damaged-list", why: `${unread.why} ${unread.fix}` };
}

/** The wire a request came in on: the two Anthropic routes, or the two OpenAI ones. */
export type EndpointWire = "anthropic" | "openai";

/**
 * The status a harness's chat reads "no account serves" with: one its app shows the sentence at, without sending the
 * request again. Claude Code puts words of its own in place of a 404's, and calls a 403 a failed sign-in; Codex shows a
 * 400 as raw JSON. What may be over by itself is a 503, which every app sends again.
 */
export const noAccountStatus = (wire: EndpointWire, mayPass?: boolean): number =>
  mayPass ? 503 : wire === "anthropic" ? 400 : 404;

/** The stop of a request whose pool as a whole gives no account, as the chat's reader may read it. */
export function poolStopError(params: {
  stop: PoolStop;
  wire: EndpointWire;
  caller: Pick<HarnessCaller, "sessionKey">;
  cfg?: PlayerOneConfig;
}): ProtocolRequestError {
  const { stop, wire, caller, cfg } = params;
  const status = noAccountStatus(wire, stop.mayPass);
  const said = reasonForReader({ reason: stop.why, status, sessionKey: caller.sessionKey, ...(cfg ? { cfg } : {}) });
  return new ProtocolRequestError(status, said);
}

/** Whether the chat's reader may see no account, pool or page: someone from outside, or a sandboxed session. */
export function readerSeesNoAccounts(params: { sessionKey: string; cfg?: PlayerOneConfig }): boolean {
  return isSessionTurnOutside(params.sessionKey) || sessionSandboxedOrUnknown(params);
}

/**
 * `reason` as the chat's reader may read it; the log keeps it when they may not, for the operator to find. Its status is
 * set by the reason alone, the same for every reader, and says which of the two sentences replaces it.
 */
export function reasonForReader(params: {
  reason: string;
  status: number;
  sessionKey: string;
  cfg?: PlayerOneConfig;
}): string {
  const { reason, status, ...reader } = params;
  const noReason = status === 503 ? NO_REASON_MAY_PASS : NO_REASON_STAYS;
  if (reason === noReason || !readerSeesNoAccounts(reader)) {
    return reason;
  }
  log.info(`evt=harness-no-account-withheld session=${reader.sessionKey} reason=${JSON.stringify(reason)}`);
  return noReason;
}

/**
 * The stop as the chat's reader may read it, with its status kept: a neutral sentence for a reader who may see no
 * accounts (`readerSeesNoAccounts`). For anyone else the pool's own reason goes before one about a single account, which no
 * change to that account would mend.
 */
export function stopForReader(params: {
  error: ProtocolRequestError;
  pool: Pick<HarnessPool, "caller" | "noAccountWhy">;
  cfg?: PlayerOneConfig;
}): ProtocolRequestError {
  const { error, pool, cfg } = params;
  if (!pool.caller?.harness) {
    return error;
  }
  const { sessionKey } = pool.caller;
  const waits = error instanceof ModelWaitsForYesError;
  // A wait for the operator's yes names no account, and tells a sandboxed session that they were asked.
  if (waits && !isSessionTurnOutside(sessionKey)) {
    return error;
  }
  const reason = waits || error instanceof LeftAccountStop ? error.message : (pool.noAccountWhy ?? error.message);
  const said = reasonForReader({ reason, status: error.status, sessionKey, ...(cfg ? { cfg } : {}) });
  return said === error.message ? error : new ProtocolRequestError(error.status, said);
}

/**
 * A refusal (403) met before any account was tried, as the chat's reader may read it: a provider switched off, the
 * account named for the chat or by its routing entry, a model that waits for a yes. Anything else is returned as it is.
 */
export function refusalForReader(params: {
  error: unknown;
  caller: HarnessCaller | undefined;
  cfg?: PlayerOneConfig;
}): unknown {
  const { error, caller, cfg } = params;
  return error instanceof ProtocolRequestError && error.status === 403
    ? stopForReader({ error, pool: { caller }, ...(cfg ? { cfg } : {}) })
    : error;
}

/** Runs `step`, its refusal in the words the chat's reader may read. */
export function withReadersRefusal<T>(
  chat: { caller: HarnessCaller | undefined; cfg?: PlayerOneConfig },
  step: () => T,
): T {
  try {
    return step();
  } catch (error) {
    throw refusalForReader({ error, ...chat });
  }
}
