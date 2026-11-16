import type { SessionEntry } from "../../config/sessions/types.js";
import type { ResolvedRoute } from "../routing/router.js";

/**
 * Whether a chat's turn may ask Auto at all: it started on Auto, or its route
 * is an Auto pick. Cheap, no store read, so a turn path checks it before it
 * loads Auto (ask.ts).
 */
export function autoMayAsk(entry: SessionEntry | undefined, route: ResolvedRoute): boolean {
  return entry?.autoModelPending === true || route.autoPick !== undefined;
}

/**
 * Whether a chat asks Auto before this turn (ask.ts runs the ask, for the web
 * app's and agents' turns and a messaging channel's).
 * A chat started on Auto asks on its first turn; one whose route is an Auto
 * pick asks once, on the first turn it has not asked on. Nothing asks when the
 * chat is pinned, when the caller named a model for the run, or while a live
 * voice route serves it.
 */
export function shouldAskAuto(params: {
  startedOnAuto: boolean;
  routeIsAutoPick: boolean;
  askedBefore: boolean;
  pinned: boolean;
  callerNamedModel: boolean;
  liveVoiceRoute: boolean;
}): boolean {
  const wanted = params.startedOnAuto || (params.routeIsAutoPick && !params.askedBefore);
  return wanted && !params.pinned && !params.callerNamedModel && !params.liveVoiceRoute;
}
