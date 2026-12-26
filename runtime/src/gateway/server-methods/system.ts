import { mutateConfigFile } from "../../config/mutate.js";
import { resolveMainSessionKeyFromConfig } from "../../config/sessions.js";
import { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem } from "../../infra/device-identity.js";
import { getLastSentryEvent } from "../../infra/sentry-events.js";
import { setSentryEnabled } from "../../infra/sentry-runner.js";
import { enqueueSystemEvent, isSystemEventContextChanged } from "../../infra/system-events.js";
import { listSystemPresence, updateSystemPresence } from "../../infra/system-presence.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { broadcastPresenceSnapshot } from "../server/presence-events.js";
import { isInternalGatewayRuntimeCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

export const systemHandlers: GatewayRequestHandlers = {
  "gateway.identity.get": ({ respond }) => {
    const identity = loadOrCreateDeviceIdentity();
    respond(
      true,
      {
        deviceId: identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      },
      undefined,
    );
  },
  /**
   * Force a full runtime restart by touching `env.vars` in 1p.json: an
   * env mutation matches no reload rule, so the config watcher falls through to
   * a restart instead of a hot reload.
   *
   * The response is flushed BEFORE the write, and the write is deferred by
   * 500 ms, because the process dies moments later -- a client that waited for
   * the write would see a dropped socket rather than a success.
   *
   * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/admin.ts`);
   * the body is the plugin's, the method keeps its WRITE scope, and
   * `api.logger.warn` became `context.logGateway.warn`, which is the same sink.
   */
  "gateway.restart": ({ respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may restart the gateway."),
      );
      return;
    }
    respond(true, { restarting: true });
    // Touch config after response flushes to trigger the file-watcher restart
    setTimeout(async () => {
      try {
        await mutateConfigFile(
          (config) => {
            // env.vars changes match no reload rule, so they trigger a full runtime restart
            config.env ??= {};
            config.env.vars ??= {};
            config.env.vars.PLAYER_ONE_RESTART_AT = new Date().toISOString();
            return true;
          },
          { label: "gateway-restart-touch" },
        );
      } catch (err) {
        context.logGateway.warn(`gateway.restart: config touch failed: ${textFromUnknown(err)}`);
      }
    }, 500);
  },
  "last-sentry": ({ respond }) => {
    respond(true, getLastSentryEvent(), undefined);
  },
  "set-sentry": ({ params, respond }) => {
    const enabled = params.enabled;
    if (typeof enabled !== "boolean") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid set-sentry params: enabled (boolean) required"),
      );
      return;
    }
    setSentryEnabled(enabled);
    respond(true, { ok: true, enabled }, undefined);
  },
  "system-presence": ({ respond }) => {
    const presence = listSystemPresence();
    respond(true, presence, undefined);
  },
  "system-event": ({ params, respond, context }) => {
    const text = typeof params.text === "string" ? params.text.trim() : "";
    if (!text) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "text required"));
      return;
    }
    const sessionKey = resolveMainSessionKeyFromConfig();
    const deviceId = typeof params.deviceId === "string" ? params.deviceId : undefined;
    const instanceId = typeof params.instanceId === "string" ? params.instanceId : undefined;
    const host = typeof params.host === "string" ? params.host : undefined;
    const ip = typeof params.ip === "string" ? params.ip : undefined;
    const mode = typeof params.mode === "string" ? params.mode : undefined;
    const version = typeof params.version === "string" ? params.version : undefined;
    const platform = typeof params.platform === "string" ? params.platform : undefined;
    const deviceFamily = typeof params.deviceFamily === "string" ? params.deviceFamily : undefined;
    const modelIdentifier = typeof params.modelIdentifier === "string" ? params.modelIdentifier : undefined;
    const lastInputSeconds =
      typeof params.lastInputSeconds === "number" && Number.isFinite(params.lastInputSeconds)
        ? params.lastInputSeconds
        : undefined;
    const reason = typeof params.reason === "string" ? params.reason : undefined;
    const roles =
      Array.isArray(params.roles) && params.roles.every((t) => typeof t === "string") ? params.roles : undefined;
    const scopes =
      Array.isArray(params.scopes) && params.scopes.every((t) => typeof t === "string") ? params.scopes : undefined;
    const tags =
      Array.isArray(params.tags) && params.tags.every((t) => typeof t === "string") ? params.tags : undefined;
    const presenceUpdate = updateSystemPresence({
      text,
      deviceId,
      instanceId,
      host,
      ip,
      mode,
      version,
      platform,
      deviceFamily,
      modelIdentifier,
      lastInputSeconds,
      reason,
      roles,
      scopes,
      tags,
    });
    const isNodePresenceLine = text.startsWith("Node:");
    if (isNodePresenceLine) {
      const next = presenceUpdate.next;
      const changed = new Set(presenceUpdate.changedKeys);
      const reasonValue = next.reason ?? reason;
      const normalizedReason = (reasonValue ?? "").toLowerCase();
      const ignoreReason = normalizedReason.startsWith("periodic") || normalizedReason === "heartbeat";
      const hostChanged = changed.has("host");
      const ipChanged = changed.has("ip");
      const versionChanged = changed.has("version");
      const modeChanged = changed.has("mode");
      const reasonChanged = changed.has("reason") && !ignoreReason;
      const hasChanges = hostChanged || ipChanged || versionChanged || modeChanged || reasonChanged;
      if (hasChanges) {
        const contextChanged = isSystemEventContextChanged(sessionKey, presenceUpdate.key);
        const parts: string[] = [];
        if (contextChanged || hostChanged || ipChanged) {
          const hostLabel = next.host?.trim() || "Unknown";
          const ipLabel = next.ip?.trim();
          parts.push(`Node: ${hostLabel}${ipLabel ? ` (${ipLabel})` : ""}`);
        }
        if (versionChanged) {
          parts.push(`app ${next.version?.trim() || "unknown"}`);
        }
        if (modeChanged) {
          parts.push(`mode ${next.mode?.trim() || "unknown"}`);
        }
        if (reasonChanged) {
          parts.push(`reason ${reasonValue?.trim() || "event"}`);
        }
        const deltaText = parts.join(" · ");
        if (deltaText) {
          enqueueSystemEvent(deltaText, {
            sessionKey,
            contextKey: presenceUpdate.key,
          });
        }
      }
    } else {
      enqueueSystemEvent(text, { sessionKey });
    }
    broadcastPresenceSnapshot({
      broadcast: context.broadcast,
      incrementPresenceVersion: context.incrementPresenceVersion,
      getHealthVersion: context.getHealthVersion,
    });
    respond(true, { ok: true }, undefined);
  },
};
