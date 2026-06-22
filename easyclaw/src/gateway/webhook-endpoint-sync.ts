// Gateway side of the unified-webhook seam (Plan 04): turn config-declared hooks
// (`hooks.mappings`) + the built-in /hooks endpoints into registry rows, so they
// show up and get fire-tracked in /manage/webhooks alongside the Flowdown
// webhooks. The registry lives in `plugin/`; we reach it only through the
// fail-open bridge singleton (never importing plugin code).
//
// Called after the gateway resolves hooks config -- on boot (server-runtime-config)
// AND on every hot-reload (server-reload-handlers). Config stays the source of
// definition; the registry is the source of tracking/visibility. Whole thing is
// best-effort: a failure here must never affect config apply or request handling
// (section 10, gap 5: never block the reload; never mass-revoke on a parse miss).

import type { OpenClawConfig } from "../config/config.js";
import {
  getWebhookRegistryBridge,
  type WebhookConfigEndpointSpec,
} from "../infra/webhook-registry-bridge.js";
import { getChildLogger } from "../logging.js";
import { resolveHookMappings } from "./hooks-mapping.js";

const log = getChildLogger({ module: "webhook-sync" });

/**
 * Reconcile the registry's `config`-source rows to match the current
 * `hooks.mappings` (+ the two built-in endpoints). No-op when the plugin
 * registry is absent or hooks are disabled (we do NOT mass-revoke on a disable
 * toggle -- the rows simply stop being served by the gateway).
 */
export function reconcileWebhookEndpointsFromConfig(cfg: OpenClawConfig): void {
  const bridge = getWebhookRegistryBridge();
  if (!bridge) {
    return; // unified registry not present in this build -- nothing to track
  }
  if (cfg.hooks?.enabled !== true) {
    return; // hooks off: skip (avoid mass-revoking config rows on a toggle)
  }
  try {
    const specs: WebhookConfigEndpointSpec[] = [
      // Built-in endpoints, always present when hooks are enabled.
      {
        key: "builtin:wake",
        name: "wake",
        kind: "agent_turn",
        target: { mode: "wake", builtin: true },
        auth: { mode: "bearer" },
        creator: "system",
      },
      {
        key: "builtin:agent",
        name: "agent",
        kind: "agent_turn",
        target: { builtin: true },
        auth: { mode: "bearer" },
        creator: "system",
      },
    ];

    for (const m of resolveHookMappings(cfg.hooks)) {
      // The endpoint name is the URL path segment (matchPath). Mappings that
      // match by payload source rather than path have no stable URL name, so
      // they cannot be represented as a named registry row -- skip them.
      const name = m.matchPath?.trim();
      if (!name) {
        continue;
      }
      const isNotify = m.action === "notify";
      const isWake = m.action === "wake";
      const kind = isNotify ? "notify" : "agent_turn";
      const target: Record<string, unknown> = isNotify
        ? {
            channel: m.channel,
            to: m.to,
            accountId: m.accountId,
            messageTemplate: m.messageTemplate ?? m.textTemplate,
          }
        : isWake
          ? { mode: "wake", textTemplate: m.textTemplate }
          : {
              agentId: m.agentId,
              messageTemplate: m.messageTemplate,
              deliver: m.deliver,
              channel: m.channel,
              to: m.to,
              model: m.model,
              thinking: m.thinking,
              timeoutSeconds: m.timeoutSeconds,
            };
      specs.push({
        key: m.id || name,
        name,
        kind,
        target,
        // Config hooks authenticate with the shared gateway bearer token.
        auth: { mode: "bearer" },
        creator: "operator",
      });
    }

    bridge.reconcileConfigHooks(specs, { revokeMissing: true });
  } catch (err) {
    log.warn({ err: String(err) }, "webhook config reconcile failed (continuing)");
  }
}
