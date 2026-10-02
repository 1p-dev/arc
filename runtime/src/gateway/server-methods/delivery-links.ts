import { clearMainChatRecordOf } from "../../routing/legacy-dm-resume.js";
import { unpinDelivery } from "../../routing/main-chat-unlink.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import { requireSkillsAcknowledgement } from "./config.js";
import type { GatewayRequestHandlers } from "./types.js";

// The explicit unlink as an RPC: what `agents unpin-delivery` does, for callers with
// no shell (an agent's gateway tool, the UI). A config write that drops a delivery
// binding is not an unlink; this is. It sits under `config.` so it needs the same
// admin scope as every config write, shares their write budget and, like
// config.patch and config.apply, refuses a caller that has not loaded the
// config-safety skills (`acknowledged_skills_loaded: true`).

export const deliveryLinkHandlers: GatewayRequestHandlers = {
  "config.delivery.unpin": async ({ params, respond, client, context }) => {
    const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
    if (!sessionKey || sessionKey.length > 512) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "config.delivery.unpin requires sessionKey"));
      return;
    }
    if (!requireSkillsAcknowledgement(params, "config.delivery.unpin", respond)) {
      return;
    }
    try {
      const failedClears: string[] = [];
      const outcome = await unpinDelivery({
        sessionKey,
        // In the runtime the main chat's record can be cleared at once; the session
        // store's lock is per process, which is why the CLI leaves this to a reload.
        afterUnlink: async (cfg, unlinked) => {
          for (const link of unlinked) {
            try {
              await clearMainChatRecordOf(cfg, link);
            } catch (error) {
              failedClears.push(`${link.channel}:${link.peerId}: ${formatForLog(error)}`);
            }
          }
        },
      });
      if (outcome.status === "invalid-config") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid config; fix before unpinning"));
        return;
      }
      if (outcome.status === "conflict") {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "config changed while unpinning; read it again and retry"),
        );
        return;
      }
      if (outcome.status === "unpinned") {
        context?.logGateway?.info(
          `config.delivery.unpin ${formatControlPlaneActor(resolveControlPlaneActor(client))} session=${outcome.sessionKey} removed=${outcome.removed.length} unlinked=${outcome.unlinked.length}`,
        );
      }
      for (const failure of failedClears) {
        context?.logGateway?.warn(`config.delivery.unpin: main chat record not cleared for ${failure}`);
      }
      respond(true, {
        ok: true,
        action: outcome.status === "none" ? "none" : outcome.removed.length > 0 ? "removed" : "unlinked",
        sessionKey: outcome.sessionKey,
        unlinked:
          outcome.status === "unpinned"
            ? outcome.unlinked.map(({ channel, accountId, peerId }) => ({ channel, accountId, to: peerId }))
            : [],
      });
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
