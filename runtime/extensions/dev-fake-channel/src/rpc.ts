import type { PlayerOnePluginApi, GatewayRequestHandlerOptions } from "player-one/plugin-sdk/core";
import { isDevFakeChannelEnabled } from "./gate.js";
import { injectDevFakeInbound, parseDevFakeInboundParams, type DevFakeInboundRuntime } from "./inbound.js";
import { getDevFakeOutbox } from "./outbox.js";

/**
 * The fake operator's gateway methods.
 *
 *   devFakeChannel.inbound  a message from the operator: `kind` text, reply or
 *                           button (see inbound.ts). Answers once the message is
 *                           accepted; `wait: true` answers when the turn it
 *                           started has finished.
 *   devFakeChannel.outbox   what the platform sent, oldest first; `since` is the
 *                           `cursor` of an earlier answer, `conversationId` and
 *                           `limit` narrow it.
 *   devFakeChannel.reset    empty the outbox.
 *
 * Registered only when the gate is open, and each asks it again, so a process
 * whose environment changed since boot answers "disabled" rather than serving.
 * These dev-only methods are explicitly classified as `operator.admin` in
 * `gateway/method-scopes.ts`, so a caller needs the operator's admin scope.
 */

export const DEV_FAKE_CHANNEL_METHODS = [
  "devFakeChannel.inbound",
  "devFakeChannel.outbox",
  "devFakeChannel.reset",
] as const;

type Respond = GatewayRequestHandlerOptions["respond"];

function refuse(respond: Respond, code: "INVALID_REQUEST" | "UNAVAILABLE", error: string, message: string): void {
  respond(false, { error, message }, { code, message });
}

function gateShut(respond: Respond): boolean {
  if (isDevFakeChannelEnabled()) {
    return false;
  }
  refuse(
    respond,
    "UNAVAILABLE",
    "dev_fake_channel_disabled",
    "The dev fake channel runs only on a development machine (PLAYER_ONE_DEV_FAKE_PROVIDER=1, outside Kubernetes).",
  );
  return true;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

export function createDevFakeChannelHandlers(deps: {
  runtime: DevFakeInboundRuntime;
  logger: { info?: (message: string) => void; warn: (message: string) => void };
}): Record<(typeof DEV_FAKE_CHANNEL_METHODS)[number], (opts: GatewayRequestHandlerOptions) => Promise<void>> {
  return {
    "devFakeChannel.inbound": async ({ params, respond }) => {
      if (gateShut(respond)) {
        return;
      }
      const parsed = parseDevFakeInboundParams(params ?? {});
      if (!parsed.ok) {
        refuse(respond, "INVALID_REQUEST", "invalid_params", parsed.error);
        return;
      }
      try {
        const { accepted, done } = await injectDevFakeInbound({
          request: parsed.request,
          runtime: deps.runtime,
          log: deps.logger,
        });
        if (params?.wait === true) {
          await done;
          respond(true, { ok: true, ...accepted, finished: true });
          return;
        }
        done.catch((err) => deps.logger.warn(`[dev-fake-channel] inbound dispatch failed: ${String(err)}`));
        respond(true, { ok: true, ...accepted, finished: false });
      } catch (err) {
        refuse(respond, "UNAVAILABLE", "inbound_failed", err instanceof Error ? err.message : String(err));
      }
    },

    "devFakeChannel.outbox": async ({ params, respond }) => {
      if (gateShut(respond)) {
        return;
      }
      const conversationId = typeof params?.conversationId === "string" ? params.conversationId.trim() : "";
      respond(
        true,
        getDevFakeOutbox().list({
          since: readNumber(params?.since),
          limit: readNumber(params?.limit),
          ...(conversationId ? { conversationId } : {}),
        }),
      );
    },

    "devFakeChannel.reset": async ({ respond }) => {
      if (gateShut(respond)) {
        return;
      }
      respond(true, { ok: true, cleared: getDevFakeOutbox().reset() });
    },
  };
}

export function registerDevFakeChannelMethods(api: PlayerOnePluginApi): void {
  const handlers = createDevFakeChannelHandlers({ runtime: api.runtime, logger: api.logger });
  for (const method of DEV_FAKE_CHANNEL_METHODS) {
    api.registerGatewayMethod(method, handlers[method]);
  }
}
