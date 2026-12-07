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
import { resolveCommandAuthorization } from "../command-auth.js";
import type { MsgContext } from "../templating.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import { resolveSessionStateKey } from "./session.js";

export type InboundTurnUseParams = {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  /** The session the message goes to, when the caller already resolved it. */
  sessionKey?: string;
  /** What started the run: a heartbeat for the agent's own, else a person's message. */
  trigger?: string;
};

/** The context of the turn an inbound message starts, as its run will read it. */
export function inboundTurnUseContext(params: InboundTurnUseParams): TurnUseContext {
  const { ctx, cfg } = params;
  const auth = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: ctx.CommandAuthorized === true });
  const sessionKey = params.sessionKey?.trim() || resolveSessionStateKey({ ctx, cfg });
  const messageProvider = resolveOriginMessageProvider({
    originatingChannel: ctx.OriginatingChannel,
    provider: ctx.Provider,
  });
  return readTurnUseContextOfRun({
    ...(sessionKey ? { sessionKey } : {}),
    ...(ctx.InputProvenance ? { inputProvenance: ctx.InputProvenance } : {}),
    senderIsOwner: auth.senderIsOwner,
    ownerAuthoritySource: auth.ownerAuthoritySource,
    ...(messageProvider ? { messageProvider } : {}),
    trigger: params.trigger ?? "user",
  });
}

/** Runs `fn` as the turn an inbound message starts: every key asked for in it is judged by that turn. */
export function withInboundTurnUseScope<T>(params: InboundTurnUseParams, fn: () => T): T {
  return runInTurnUseScope(inboundTurnUseContext(params), fn);
}
