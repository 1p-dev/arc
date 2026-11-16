/**
 * The model requests the voice tunnel has in flight, and the one place they
 * are stopped.
 *
 * Each `llm.*` request the voice-bot sends is proxied to this runtime's own
 * `/v1/chat/completions` (`tunnel.ts`, proxyLLMRequest), and its fetch carries
 * the signal of an AbortController kept here, under the request's correlation
 * id, until the request settles. Aborting that fetch closes the local
 * connection, and the endpoint's disconnect handler (`gateway/openai-http.ts`,
 * `res` "close" while unfinished) aborts the run with `connection_lost`. That
 * handler stays the surface's one abort path: nothing here touches a run.
 *
 * One thing stops a request: a `cancel` from the voice-bot, which it sends
 * only when the caller interrupts the reply (a barge-in). A hang-up, the
 * voice-bot's pipeline stopping, the tunnel's socket closing and the tunnel
 * being destroyed stop nothing: the run finishes unheard, so what the caller
 * asked for just before hanging up still gets done (operator, 2026-11-13). Its
 * chunks have nowhere to go: they are dropped here while no socket is open, and
 * by the voice-bot, which knows no such id, once one is open again.
 *
 * An unknown or already settled id is ignored. An aborted request is the
 * expected outcome, not a failure: the proxy sends nothing more for it and
 * logs no error.
 */
export class TunnelRequestsInFlight {
  private readonly requests = new Map<string, AbortController>();

  /** Track a request from now until `settle`; its fetch takes the returned controller's signal. */
  begin(id: string): AbortController {
    const controller = new AbortController();
    this.requests.set(id, controller);
    return controller;
  }

  /** The request is over, however it ended. Only its own entry goes: a reused id's newer request stays. */
  settle(id: string, controller: AbortController): void {
    if (this.requests.get(id) === controller) {
      this.requests.delete(id);
    }
  }

  /** Abort one request; false when the id is unknown or already settled. */
  cancel(id: string, reason: string): boolean {
    const controller = this.requests.get(id);
    if (!controller) {
      return false;
    }
    this.requests.delete(id);
    controller.abort(new Error(reason));
    return true;
  }
}
