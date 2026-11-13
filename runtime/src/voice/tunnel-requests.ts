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
 * Three things stop a request:
 * - a `cancel` from the voice-bot, sent when the caller abandons the reply
 *   (a barge-in, or the call ending mid-reply);
 * - the tunnel's socket closing, and
 * - the tunnel being destroyed: nobody can hear those replies any more, and
 *   the voice-bot has already failed every request it sent on that socket.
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

  /** Abort every request in flight; returns how many there were. */
  abortAll(reason: string): number {
    const controllers = [...this.requests.values()];
    this.requests.clear();
    for (const controller of controllers) {
      controller.abort(new Error(reason));
    }
    return controllers.length;
  }
}
