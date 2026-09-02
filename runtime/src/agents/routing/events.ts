import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("model-router");

/**
 * Model Router events. One sink, set by the gateway at boot (wired to its
 * event bus / system-transcript writers). Unset sink = log-only; the
 * subsystem never depends on a listener being present.
 */

export type RouteEvent =
  | { type: "route.resolved"; sessionId?: string; ruleId?: string; source: string; primary: string }
  | { type: "route.activated"; sessionId: string; owner: string; reason?: string }
  | {
      type: "route.deactivated";
      sessionId: string;
      owner: string;
      reason: "released" | "expired" | "replaced";
    }
  | {
      type: "route.model_unavailable";
      model: string;
      where: string;
      reason: "not_in_catalog" | "model_not_found";
    }
  /**
   * Every model in a chain was flagged unavailable, so the compiler kept them
   * rather than resolving to nothing. The flags are a cache of past dispatch
   * failures and have been wrong before, so a chain that would otherwise be
   * empty fails open onto them. Never silent: an operator seeing repeated
   * dispatch failures on these models has a real quarantine, not a stale flag.
   */
  | { type: "route.quarantine_fail_open"; models: string[]; where: string }
  | {
      type: "route.capability_warning";
      model: string;
      role: string;
      grade: "limited" | "unsupported";
      ruleId?: string;
    }
  | { type: "route.rule_pruned"; ruleId: string; referenceKind: string; referenceId: string }
  | { type: "route.migration_failed"; error: string }
  | { type: "route.compile_problem"; problem: string }
  /**
   * The routing table was replaced (rules/lists/default/providerOrder --
   * e.g. the operator dragged the provider order). UI surfaces showing
   * resolved or default routes re-resolve on this.
   */
  | { type: "route.table_updated"; revision?: number };

type RouteEventSink = (event: RouteEvent) => void;

let eventSink: RouteEventSink | null = null;

export function setRouteEventSink(sink: RouteEventSink | null): void {
  eventSink = sink;
}

export function emitRouteEvent(event: RouteEvent): void {
  // Resolution happens on every message; only non-routine events are logged.
  if (event.type !== "route.resolved") {
    log.info(`${event.type} ${JSON.stringify(event)}`);
  }
  try {
    eventSink?.(event);
  } catch (err) {
    log.warn(`route event sink threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}
