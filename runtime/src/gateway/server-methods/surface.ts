import { sessionIndexMarkRead } from "../../chat-catalog/session-index.js";
import { emitSessionIndexRead } from "../../infra/domain-events/publishers.js";
import {
  attachSurface,
  detachSurface,
  getActiveSurfaces,
  hasDynamicSurface,
  refreshSurface,
  RPC_ATTACHABLE_SURFACES,
} from "../../sessions/surface-presence.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `surface.presence` -- dynamic viewers report themselves on a session so the
 * standing `[Active surfaces: ...]` prompt line stays true
 * (planning/chat-surface/surface-presence.md).
 *
 * Callers: the web UI's chat view (surface `webchat`, registry-only) and the
 * site-assist panel (surface `site-assist`, entry-worthy); easy-rider later.
 * Voice does NOT come through here -- its presence is owned by the
 * voice.session.* lifecycle, which carries richer call state.
 *
 * Contract: `attach` on open, `refresh` on a slow timer while open (60s),
 * `detach` on close. Refresh silently re-registers after a runtime restart or
 * TTL sweep, so a missed detach (crashed tab) self-heals: the record expires
 * five minutes after the last refresh.
 *
 * Moved from the plugin in plugin-migration chunk 14; the body is the plugin's,
 * the method keeps its WRITE scope (`method-scopes.ts`), and `api.logger.warn`
 * became `context.logGateway.warn`, which is the same sink -- the runtime hands
 * the plugin registry that exact logger.
 */
export const surfaceHandlers: GatewayRequestHandlers = {
  "surface.presence": async ({ params, respond, context }) => {
    try {
      const sessionKey = typeof params?.sessionKey === "string" ? params.sessionKey.trim() : "";
      const surface = typeof params?.surface === "string" ? params.surface.trim() : "";
      const instanceId = typeof params?.instanceId === "string" ? params.instanceId.trim() : "";
      const event = typeof params?.event === "string" ? params.event.trim() : "";

      if (!sessionKey || !instanceId || !["attach", "refresh", "detach"].includes(event)) {
        return respond(false, undefined, {
          code: "surface_presence_invalid",
          message: "Provide sessionKey, instanceId, and event (attach | refresh | detach).",
        });
      }
      if (!RPC_ATTACHABLE_SURFACES.has(surface)) {
        return respond(false, undefined, {
          code: "surface_presence_unknown_surface",
          message: `Unknown surface "${surface}" (${Array.from(RPC_ATTACHABLE_SURFACES).join(", ")}).`,
        });
      }

      const wasPresent = hasDynamicSurface(sessionKey, surface);
      if (event === "attach") {
        attachSurface(sessionKey, { surface, instanceId });
      } else if (event === "refresh") {
        refreshSurface(sessionKey, { surface, instanceId });
      } else {
        detachSurface(sessionKey, surface, instanceId);
      }

      // Opening a chat marks it read. Reuse the presence RPC the UI already
      // sends, so navigation adds no request. A refresh only does this when it
      // genuinely re-registers presence after a runtime restart or TTL sweep;
      // ordinary 60-second heartbeats perform no database work.
      if (surface === "webchat" && event !== "detach" && !wasPresent) {
        try {
          const changed = sessionIndexMarkRead(sessionKey);
          if (changed) {
            emitSessionIndexRead(sessionKey);
          }
        } catch (error) {
          // Presence is part of prompt context and must remain available if the
          // optional sidebar index is temporarily unavailable.
          context.logGateway.warn(`surface.presence: mark-read failed: ${String(error)}`);
        }
      }

      respond(true, {
        ok: true,
        active: getActiveSurfaces(sessionKey).map((s) => s.surface),
      });
    } catch (error) {
      respond(false, undefined, {
        code: "surface_presence_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
