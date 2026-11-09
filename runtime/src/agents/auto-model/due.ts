/**
 * Whether a chat asks Auto before this turn (commands/agent.ts runs the ask).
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
