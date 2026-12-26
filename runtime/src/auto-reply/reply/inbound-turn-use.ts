/**
 * The turn an inbound message starts, for the side calls made for it before its run starts (T-1207, "Other people's
 * use covers side calls"): reading its pictures, PDFs and recordings, describing a sticker, Auto's model choice, a
 * `/btw` answer. Those run outside the run's turn scope (`agents/turn-use-scope.ts`), so they carry the turn
 * themselves.
 *
 * Read by the run's own reader (`readTurnUseContextOfRun`) over the facts the run is given for the same message: its
 * session, its provenance, its sender's owner authority (`resolveCommandAuthorization`, as the command context reads
 * it) and its channel (`resolveOriginMessageProvider`). No second reader of origin.
 */

import { readTurnUseContextOfRun } from "../../agents/turn-use-context-of-run.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveCommandAuthorization } from "../command-auth.js";
import type { MsgContext } from "../templating.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import { resolveSessionStateKey } from "./session.js";

/** What a message's session context adds when the message itself leaves a fact out (`sessionCtx`, from `initSessionState`). */
export type MessageOriginSessionFacts = Pick<MsgContext, "OriginatingChannel" | "Provider" | "InputProvenance">;

/**
 * Pure. The origin facts a message's run is given (`get-reply-run.ts` builds its run from these, T-1207): its channel
 * and its provenance, the message's own first and its session context's after. One expression for the run and for
 * what runs before it, so the two never read a message differently.
 */
export function messageOriginFacts(
  ctx: MsgContext,
  sessionCtx?: MessageOriginSessionFacts,
): { messageProvider?: string; inputProvenance?: MsgContext["InputProvenance"] } {
  const messageProvider = resolveOriginMessageProvider({
    originatingChannel: ctx.OriginatingChannel ?? sessionCtx?.OriginatingChannel,
    // Prefer Provider over Surface for fallback channel identity: Surface can carry relayed metadata (for example
    // "webchat") while Provider still reflects the active channel.
    provider: ctx.Provider ?? ctx.Surface ?? sessionCtx?.Provider,
  });
  const inputProvenance = ctx.InputProvenance ?? sessionCtx?.InputProvenance;
  return { ...(messageProvider ? { messageProvider } : {}), ...(inputProvenance ? { inputProvenance } : {}) };
}

export type InboundTurnUseParams = {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  /** The session the message goes to, when the caller already resolved it. */
  sessionKey?: string;
  /** The message's session context, once `initSessionState` made it: what the run reads beside the message. */
  sessionCtx?: MessageOriginSessionFacts;
  /** What started the run: a heartbeat for the agent's own, else a person's message. */
  trigger?: string;
};

/** The context of the turn an inbound message starts, as its run will read it. */
export function inboundTurnUseContext(params: InboundTurnUseParams): TurnUseContext {
  const { ctx, cfg } = params;
  // As the run's command context reads it (`buildCommandContext`), so the sender's owner authority is the run's.
  const auth = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: ctx.CommandAuthorized === true });
  const sessionKey = params.sessionKey?.trim() || resolveSessionStateKey({ ctx, cfg });
  return readTurnUseContextOfRun({
    ...(sessionKey ? { sessionKey } : {}),
    ...messageOriginFacts(ctx, params.sessionCtx),
    senderIsOwner: auth.senderIsOwner,
    ownerAuthoritySource: auth.ownerAuthoritySource,
    trigger: params.trigger ?? "user",
  });
}

/** Whether an outside contact reads the answer to this message on a channel. A message nobody can place counts as theirs. */
export function inboundReaderIsContact(params: InboundTurnUseParams): boolean {
  try {
    return (
      !isInternalMessageChannel(messageOriginFacts(params.ctx, params.sessionCtx).messageProvider) &&
      inboundTurnUseContext(params).outside
    );
  } catch {
    return true;
  }
}

/** Runs `fn` as the turn an inbound message starts: every key asked for in it is judged by that turn. */
export function withInboundTurnUseScope<T>(params: InboundTurnUseParams, fn: () => T): T {
  return runInTurnUseScope(inboundTurnUseContext(params), fn);
}
