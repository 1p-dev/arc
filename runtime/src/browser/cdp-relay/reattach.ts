/**
 * Getting a relayed call through when the relay it was using has ended.
 *
 * The extension's Playwright and the relay take turns on a tab's one debugger,
 * and every `browser.proxy` call takes the tab back, which ends the relay
 * (by design). A call that then runs over the relay meets
 * "SIDEKICK_TARGET_NOT_FOUND: Player One is not attached to a tab", and in a
 * live run (2026-11-14) that alternation made 77 calls take
 * 5 to 9 s each. The cure is to attach again, to the SAME tab (the person's
 * Allow still stands, so no prompt), and run the whole route again over the
 * fresh relay: never a raw frame, because Playwright's connection has to be
 * set up again. A refusal that is the person's (paused, never-capture, a
 * consent denial) is never retried; it is the answer.
 */

import { normalizeLegacySidekickErrorCode } from "../../canon/legacy-names.js";

/** Waits before each re-attach; the length is the number of tries. */
export const RELAY_REATTACH_DELAYS_MS: readonly number[] = [100, 250, 500];

/** What the retry needs of a relay session. */
export type RelaySessionLike = {
  endpoint: {
    readonly closed: boolean;
    readonly closedReason: string | null;
    readonly targetId: string;
    readonly repliesDelivered: number;
  };
};

/**
 * Whether a relay ended because the extension said it is not attached to the tab, which is what its
 * `browser.proxy` taking the debugger back looks like, and which attaching again undoes. Everything else that
 * ends a relay is a decision or a browser that is gone, and attaching again would override it: a refusal, a
 * stop, another chat, another tab, a disconnect. "The browser detached the tab" is left out on purpose, because
 * it is also what the person pressing Cancel on the debugging banner, closing the tab or opening DevTools
 * looks like, and none of those is ours to undo.
 */
export function relayWasTakenBack(endpoint: Pick<RelaySessionLike["endpoint"], "closed" | "closedReason">): boolean {
  const reason = endpoint.closed ? endpoint.closedReason : null;
  if (!reason) {
    return false;
  }
  const code = /^([A-Z][A-Z0-9_]+):\s/.exec(reason)?.[1];
  return (
    code !== undefined &&
    normalizeLegacySidekickErrorCode(code) === "SIDEKICK_TARGET_NOT_FOUND" &&
    /not attached/i.test(reason)
  );
}

/**
 * Run `run` over the session, and when it fails because the relay was taken back, attach again and run it
 * again, up to once per delay. The error of the last try is the one that surfaces, and so is anything that is
 * not the relay being taken back, and so is the attach's own refusal. A re-attach that lands on another tab
 * than the one the call was using is let go and not used. A call the browser had answered a command of before
 * the relay went is NOT run again: it may have clicked or typed, and a second time is not the same call.
 */
export async function runWithReattach<S extends RelaySessionLike, T>(params: {
  session: S;
  run: (session: S) => Promise<T>;
  /** Attach again to the tab `previous` was on. */
  attach: (previous: S) => Promise<S>;
  /** Let go of a session that was attached and not used. */
  discard: (session: S) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  /** Told the session each try runs on, so the caller's later calls join it. */
  onSession?: (session: S) => void;
  delays?: readonly number[];
}): Promise<T> {
  const delays = params.delays ?? RELAY_REATTACH_DELAYS_MS;
  let current = params.session;
  for (let attempt = 0; ; attempt += 1) {
    const answeredBefore = current.endpoint.repliesDelivered;
    try {
      return await params.run(current);
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        !relayWasTakenBack(current.endpoint) ||
        current.endpoint.repliesDelivered !== answeredBefore
      ) {
        throw error;
      }
      await params.sleep(delay);
      const next = await params.attach(current);
      if (next.endpoint.targetId !== current.endpoint.targetId) {
        await params.discard(next).catch(() => undefined);
        throw error;
      }
      current = next;
      params.onSession?.(next);
    }
  }
}
