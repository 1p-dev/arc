/**
 * Small readers the other build-gateway siblings share: trigger state after
 * acceptance, the email allow-list, and two generics.
 *
 * A sibling of `build-gateway.ts`, split under rule 10: every declaration is
 * exported here, and what is INTERNAL to the build runtime is internal by
 * being absent from that entry point's surface rather than by a keyword.
 */

/**
 * Compiling, accepting and smoke-testing a Flowdown build.
 *
 * The 75 api-free declarations of `plugin/src/flowRuntimeGateway.ts`, moved
 * verbatim under rule 10's two controls (coverage: every non-blank line lands
 * in exactly one module; identity: each body re-derived from the original's
 * line ranges and compared). What stayed is the 31 that reach
 * `PlayerOnePluginApi` -- `registerFlowRuntimeGateway`, the handler map it
 * installs, `injectMessageIntoSession`, `callAgent` -- which wait on the boot
 * wiring's retirement.
 *
 * The boundary is DIRECT api use, not reachability. A pure helper an api
 * function happens to call is still pure, and the whole reachable set would
 * have stranded 1,700 lines. This only became true when `_gatewayApi` died in
 * the previous series: one module-level handle, used for one call, pinned all
 * of this to the plugin.
 *
 * The credential executor moved as a unit -- variable, setter and reader --
 * because a setter split from its reader is two variables and an executor that
 * is silently unavailable. It is on a process-wide slot for the same reason
 * every other crossing registry in this chunk is: the loader evaluates runtime
 * modules a second time, and the plugin's boot writes through the seam.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { resolveDefaultEmailAccountId } from "../../channels/runtime-channel-send.js";
import { listEvents } from "../store/runs.js";
import { flowTriggerRequiresStagedActivation, type FlowTriggerRuntimeState } from "../store/trigger-registry.js";

export const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);

/**
 * External ingress is always registered inert. Activation is a separate
 * readiness-gated action, so an omitted, misspelt or explicitly active state
 * cannot expose a channel, webhook, poller or provider event during build.
 */
export function resolveAcceptedBuildTriggerState(
  explicitState: unknown,
  compileReport: unknown,
): FlowTriggerRuntimeState {
  const report = isPlainObject(compileReport) ? compileReport : {};
  // State is a first-class flow_build argument. Historical values nested in a
  // compile report are audit metadata, not permission to arm a route.
  const supplied = explicitState;
  const parsed = parseTriggerState(supplied);
  if (supplied !== undefined && !parsed) {
    throw new Error("flow_build: triggerState must be active, draft, or disabled.");
  }

  const subscriptions = Array.isArray(report.triggerSubscriptions) ? report.triggerSubscriptions : [];
  if (subscriptions.some(flowTriggerRequiresStagedActivation)) {
    if (parsed === "active") {
      throw new Error(
        "flow_build: external trigger subscriptions must be registered disabled. " +
          "Run the activation readiness check, then enable them with flow_triggers_set_state.",
      );
    }
    return parsed ?? "disabled";
  }
  return parsed ?? "active";
}

export function parseTriggerState(value: unknown): FlowTriggerRuntimeState | null {
  return value === "active" || value === "draft" || value === "disabled" ? value : null;
}

/**
 * Would an inbound email FROM `address` be let through the account's allowFrom
 * spam gate? Mirrors the email channel's filter: allowFrom is a case-insensitive
 * glob list (`*` wildcard); an empty/absent list means "allow everyone". Returns
 * true on any uncertainty (no config, unknown account, parse error) so callers
 * only ever warn when we are CONFIDENT the address is blocked — never a false
 * alarm. Used to flag the dead-end where a flow emails a contact and then awaits
 * a reply that the gate would silently drop. See .local/email-testers.md.
 */
export function isEmailSenderAllowed(accountIdInput: string | null | undefined, address: string): boolean {
  try {
    const addr = address.trim().toLowerCase();
    if (!addr) {
      return true;
    }
    const cfgPath = resolvePlayerOneConfigPath();
    if (!existsSync(cfgPath)) {
      return true;
    }
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      channels?: { email?: { accounts?: Record<string, { filters?: { allowFrom?: unknown } }> } };
    };
    const accounts = cfg.channels?.email?.accounts ?? {};
    const accountId = accountIdInput?.trim() || resolveDefaultEmailAccountId() || undefined;
    const allow = accountId ? accounts[accountId]?.filters?.allowFrom : undefined;
    if (!Array.isArray(allow) || allow.length === 0) {
      return true;
    } // empty list = allow all
    return allow.some((entry) => {
      if (typeof entry !== "string" || !entry.trim()) {
        return false;
      }
      const pat = entry
        .trim()
        .toLowerCase()
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      return new RegExp(`^${pat}$`).test(addr);
    });
  } catch {
    return true;
  }
}

export function throwAcceptanceAgentFixtureFailure(runId: string): void {
  const fixtureFailure = listEvents({ runId, limit: 10_000 }).find((event) => {
    if (event.kind !== "agent_call_failed" || !isPlainObject(event.payload)) {
      return false;
    }
    return (
      event.payload.status === "acceptance_fixture_missing" || event.payload.status === "acceptance_fixture_invalid"
    );
  });
  if (!fixtureFailure || !isPlainObject(fixtureFailure.payload)) {
    return;
  }
  throw new Error(
    `Flowdown acceptance smoke failed for run ${runId}: ${String(fixtureFailure.payload.message ?? fixtureFailure.payload.status)}`,
  );
}

export function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
