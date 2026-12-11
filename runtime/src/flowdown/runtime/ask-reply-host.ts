/**
 * The one capability completing a human ask needs from the plugin: turning a
 * prose reply into the ask's structured schema, which is an LLM hop and so
 * reaches `PlayerOnePluginApi`.
 *
 * Held on a process-wide slot for the reason the healing host is: threading the
 * api meant `completeAskWithReply` took it, so the acceptance smoke path took
 * it, so it kept a module-level `_gatewayApi` handle to pass on -- and that
 * handle was what pinned 3,000 lines of build and acceptance code to the plugin.
 * The api was never used by any of them except to reach this one parse.
 *
 * `resolveGlobalSingleton` rather than a module variable because the plugin
 * loader evaluates runtime modules a second time through jiti: registration
 * happens in the plugin's graph and every caller reads it runtime-side.
 *
 * Registration is IDEMPOTENT and never throws. `register()` runs more than once
 * per process, and this is `runtime/dispatcher.ts`'s own capability -- the file
 * whose one-shot hook guard dropped registrations silently, and the one whose
 * loud refusal took the runtime down on deploy 63. First call wins; a later one
 * returns.
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** What completing an ask needs that only the plugin can provide. */
export interface FlowRuntimeAskReplyHost {
  /**
   * Parse a prose reply against the ask's schema. Resolves null when the reply
   * yields nothing structured; the caller then keeps the raw text.
   */
  parseReplyAgainstSchema: (params: {
    ownerRunId: string;
    schema: unknown;
    replyText: string;
    ownerStep: string | null;
    channel?: string;
  }) => Promise<Record<string, unknown> | null>;
  info: (message: string) => void;
  warn: (message: string) => void;
}

const HOST_KEY = Symbol.for("player-one.flowdown.runtime.ask-reply-host");

interface HostSlot {
  host?: FlowRuntimeAskReplyHost;
}

function slot(): HostSlot {
  return resolveGlobalSingleton<HostSlot>(HOST_KEY, () => ({}));
}

/**
 * Register the ask-reply host, from plugin boot, with the api closed over. Safe
 * to call on every `register()` pass: the first host wins and later calls do
 * nothing.
 */
export function registerFlowRuntimeAskReplyHost(host: FlowRuntimeAskReplyHost): void {
  const current = slot();
  if (current.host) {
    return;
  }
  current.host = host;
}

/** The registered host, or undefined when nothing has registered one. */
export function getFlowRuntimeAskReplyHost(): FlowRuntimeAskReplyHost | undefined {
  return slot().host;
}

/**
 * Test-only. Not on the seam: production registers once, at boot, and an
 * exported clear is a way to lose it.
 */
export function clearFlowRuntimeAskReplyHostForTests(): void {
  delete slot().host;
}
