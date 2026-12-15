// Runtime side of the unified-webhook registry (Plan 04): turn config-declared
// hooks (`hooks.mappings`) + the built-in /hooks endpoints into registry rows, so
// they show up and get fire-tracked in /manage/webhooks alongside the Flowdown
// webhooks. The registry is runtime-owned (`../infra/webhook-endpoints.js`), so we
// call it directly -- no bridge.
//
// Called after the runtime resolves hooks config -- on boot (server-runtime-config)
// AND on every hot-reload (server-reload-handlers). Config stays the source of
// definition; the registry is the source of tracking/visibility. Whole thing is
// best-effort: a failure here must never affect config apply or request handling
// (section 10, gap 5: never block the reload; never mass-revoke on a parse miss).

import type { PlayerOneConfig } from "../config/config.js";
import {
  deriveEndpointId,
  getEndpointById,
  listActiveEndpointsBySource,
  reconcileEndpoints,
  setEndpointEnabled,
  type EndpointSpec,
} from "../infra/webhook-endpoints.js";
import { createServiceLogger, type ServiceLogger } from "../logging.js";
import { resolveHookMappings } from "./hooks-mapping.js";

// First use, not module load (see cron/store.ts for the import-cycle reason).
let logInstance: ServiceLogger | undefined;
function log(): ServiceLogger {
  logInstance ??= createServiceLogger({ module: "webhook-sync" });
  return logInstance;
}

/**
 * Reconcile the registry's `config`-source rows to match the current
 * `hooks.mappings` (+ the two built-in endpoints). When hooks are disabled the rows
 * are switched off rather than revoked: a disable toggle must not destroy operator
 * config, but it must also stop the rows reporting themselves as live.
 */
export function reconcileWebhookEndpointsFromConfig(cfg: PlayerOneConfig): void {
  if (cfg.hooks?.enabled !== true) {
    // Hooks off: the runtime serves none of these, so keep the rows (a toggle must
    // not mass-revoke operator config) but switch them off, because a row left
    // reading "On" while every POST to it 404s sends operators hunting a broken
    // endpoint instead of a disabled subsystem.
    try {
      for (const row of listActiveEndpointsBySource("config")) {
        if (row.enabled) {
          setEndpointEnabled(row.id, false, { reason: "hooks_disabled" });
        }
      }
    } catch (err) {
      log().warn({ err: String(err) }, "webhook config disable on hooks-off failed (continuing)");
    }
    return;
  }
  try {
    const specs: EndpointSpec[] = [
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
              ...(m.projectId ? { projectId: m.projectId } : {}),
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
        // Config hooks authenticate with the shared runtime bearer token.
        auth: { mode: "bearer" },
        creator: "operator",
      });
    }

    reconcileEndpoints("config", specs, { revokeMissing: true });
    // upsert deliberately leaves `enabled` alone. Only restore rows that were
    // switched off by an earlier hooks-off pass so an explicit operator disable
    // survives boots, reloads, and hooks subsystem toggles.
    for (const spec of specs) {
      const id = deriveEndpointId("config", spec.key);
      const existing = getEndpointById(id);
      if (existing && !existing.enabled && existing.disabledReason === "hooks_disabled") {
        setEndpointEnabled(id, true);
      }
    }
  } catch (err) {
    log().warn({ err: String(err) }, "webhook config reconcile failed (continuing)");
  }
}
