import { sessionIndexMarkRead } from "../../chat-catalog/session-index.js";
import { emitSessionIndexRead } from "../../infra/domain-events/publishers.js";
import {
  attachSurface,
  detachSurface,
  formatSurfaceEnvLine,
  getActiveSurfaces,
  hasDynamicSurface,
  refreshSurface,
  READING_SURFACES,
  RPC_ATTACHABLE_SURFACES,
  sanitizeSurfaceEnv,
  SURFACE_ENV_VALUE_MAX,
} from "../../sessions/surface-presence.js";
import type { SurfaceEnv } from "../../sessions/surface-presence.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/** Strip ASCII control characters (including CR/LF) so surface fields stay single-line. */
function sanitizeSurfaceField(raw: unknown, maxLength: number): string {
  if (typeof raw !== "string") {
    return "";
  }
  let cleaned = "";
  let inControlRun = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControlRun) {
        cleaned += " ";
        inControlRun = true;
      }
      continue;
    }
    inControlRun = false;
    cleaned += raw[i];
  }
  return cleaned.trim().slice(0, maxLength);
}

/** The descriptor's meta slot: whatever the client named, else the computer it
 *  reported in `env`. Trimmed and capped like every other env value. */
function resolveSurfaceMeta(raw: unknown, env: SurfaceEnv | undefined): string | undefined {
  const explicit = sanitizeSurfaceField(raw, SURFACE_ENV_VALUE_MAX);
  return explicit || env?.device;
}

/**
 * `surface.presence` -- dynamic viewers report themselves on a session so the
 * standing `[Active surfaces: ...]` prompt line stays true
 * (private-repo/1p/plans/chat-surface/sections/03-surface-presence.md).
 *
 * Callers: the web UI's chat view (surface `webchat`, registry-only), the
 * site-assist panel (surface `site-assist`), and the compact presentation the
 * Sidekick companion and extension host (`sidekick-desktop` / `sidekick-browser`,
 * both entry-worthy). Voice does NOT come through here -- its presence is
 * owned by the voice.session.* lifecycle, which carries richer call state.
 *
 * Two optional fields ride with the surface, both identifiers and both static
 * for the attachment's life (private-repo/1p/plans/sidekick/PLAN.md section 6):
 * `env`, an allowlisted object rendered as ONE extra line under the surface
 * fragment, and `meta`, the single value the descriptor folds into its own
 * label (the computer for `sidekick-desktop`, the attached page's origin for
 * `sidekick-browser`). Unknown env keys are dropped and every value is trimmed
 * and capped, so a client cannot write free text into the prompt.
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
/**
 * The tab a person is looking at, as a browser surface reports it.
 *
 * Read defensively and capped: this arrives from a page, and a title is
 * whatever a website chose to call itself. `undefined` means the caller said
 * nothing about tabs; `null` means it said there is nothing to say.
 */
function readFrontTab(raw: unknown): { host: string; title: string; at: string } | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "object") {
    return undefined;
  }
  const host = sanitizeSurfaceField((raw as { host?: unknown }).host, 200);
  const title = sanitizeSurfaceField((raw as { title?: unknown }).title, 200);
  if (!host) {
    return null;
  }
  return { host, title, at: new Date().toISOString() };
}

export const surfaceHandlers: GatewayRequestHandlers = {
  "surface.presence": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may update surface presence.",
      });
    }
    try {
      const sessionKey = typeof params?.sessionKey === "string" ? params.sessionKey.trim() : "";
      const surface = typeof params?.surface === "string" ? params.surface.trim() : "";
      const instanceId = typeof params?.instanceId === "string" ? params.instanceId.trim() : "";
      const event = typeof params?.event === "string" ? params.event.trim() : "";
      const env = sanitizeSurfaceEnv(params?.env);
      const meta = resolveSurfaceMeta(params?.meta, env);
      const envLine = env ? formatSurfaceEnvLine(env) : undefined;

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

      const frontTab = readFrontTab(params?.frontTab);
      const record = {
        surface,
        instanceId,
        ...(meta ? { meta } : {}),
        ...(envLine ? { extraLines: [envLine] } : {}),
        // Absent and null are different: absent leaves what was reported
        // standing (any surface that does not report tabs at all), and null
        // clears it, which is what a pause and a never-captured tab send.
        ...(frontTab === undefined ? {} : { frontTab: frontTab ?? undefined }),
      };

      const wasPresent = hasDynamicSurface(sessionKey, surface);
      if (event === "attach") {
        attachSurface(sessionKey, record);
      } else if (event === "refresh") {
        refreshSurface(sessionKey, record);
      } else {
        detachSurface(sessionKey, surface, instanceId);
      }

      // Opening a chat marks it read, in the web app or in a Sidekick panel. Reuse the presence RPC the UI already
      // sends, so navigation adds no request. A refresh only does this when it
      // genuinely re-registers presence after a runtime restart or TTL sweep;
      // ordinary 60-second heartbeats perform no database work.
      if (READING_SURFACES.has(surface) && event !== "detach" && !wasPresent) {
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
