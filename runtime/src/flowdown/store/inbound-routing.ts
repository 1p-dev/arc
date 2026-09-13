/**
 * Does a flow route its inbound with a model, or on its own?
 *
 * A `channel.message` trigger row declares `inbound.routing`:
 *
 *   "conversation"  (default, and what every row written before this field
 *                    existed means): the flow reads what a person wrote and
 *                    answers it, so it routes through a schema-constrained
 *                    `AgentConversation`. Build acceptance requires the router.
 *   "deterministic": the flow decides on normalised fields alone -- it
 *                    records, forwards, files, filters, or claims the message
 *                    for a machine. Build acceptance does not ask for the
 *                    router, because there is nothing for it to read.
 *
 * The half of the v5 rule that protects people is unchanged either way: the
 * message is read through `normaliseInbound`, never by parsing the raw
 * payload. Envelope shapes differ per channel and move under a flow that digs
 * through them itself. What the field drops is the MANDATORY router, which
 * 2026-05-22 made universal because compiled flows kept regex-routing human
 * sentences. A flow that answers nobody has no sentence to route, and the
 * mandate refused it anyway.
 *
 * Absent is `conversation`, so every row written before this field keeps
 * exactly the acceptance it had, and an unrecognised value reads as
 * `conversation` too: the rule is a safety gate, and a typo must fail towards
 * asking for the router rather than away from it. Acceptance refuses the typo
 * by name (`assertCompiledTriggerRowsAcceptable`) so it is fixed where it can
 * still be fixed.
 */

export type FlowInboundRouting = "conversation" | "deterministic";

export const DEFAULT_FLOW_INBOUND_ROUTING: FlowInboundRouting = "conversation";

/** The two values `inbound.routing` takes. */
export const FLOW_INBOUND_ROUTING_VALUES: readonly FlowInboundRouting[] = ["conversation", "deterministic"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseFlowInboundRouting(value: unknown): FlowInboundRouting | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalised = value.trim().toLowerCase();
  return normalised === "conversation" || normalised === "deterministic" ? normalised : undefined;
}

/**
 * The value as declared, unvalidated, so a caller can name a typo back at its
 * author. `undefined` means the row says nothing about routing.
 */
export function readRawInboundRouting(container: unknown): unknown {
  if (!isPlainObject(container) || !isPlainObject(container.inbound)) {
    return undefined;
  }
  return container.inbound.routing;
}

/**
 * A trigger row's declared routing.
 *
 * Manifest rows reach the registry in two shapes -- the row itself, and a row
 * wrapped in its own `declaration` key -- so both are read, exactly as
 * `handling` is.
 */
export function flowTriggerInboundRouting(row: unknown): FlowInboundRouting {
  if (!isPlainObject(row)) {
    return DEFAULT_FLOW_INBOUND_ROUTING;
  }
  const nested = isPlainObject(row.declaration) ? row.declaration : undefined;
  return (
    parseFlowInboundRouting(readRawInboundRouting(row)) ??
    (nested ? parseFlowInboundRouting(readRawInboundRouting(nested)) : undefined) ??
    DEFAULT_FLOW_INBOUND_ROUTING
  );
}

/** A trigger row that fires on an inbound channel message. */
export function isChannelMessageTriggerRow(row: unknown): boolean {
  if (!isPlainObject(row)) {
    return false;
  }
  const eventType = row.eventType;
  return typeof eventType === "string" && eventType.includes("channel.message");
}

/**
 * The routing a whole set of trigger rows asks for.
 *
 * A flow may carry several `channel.message` rows, and they need not agree.
 * One conversational row is enough to need the router, because that row's
 * messages are human sentences whoever else fires: the gate relaxes only for a
 * flow whose every inbound row is deterministic. A flow with no channel rows
 * at all is not this gate's business.
 */
export function resolveDeclaredInboundRouting(triggerRows: readonly unknown[]): FlowInboundRouting {
  const channelRows = triggerRows.filter((row) => isChannelMessageTriggerRow(row));
  if (channelRows.length === 0) {
    return DEFAULT_FLOW_INBOUND_ROUTING;
  }
  return channelRows.every((row) => flowTriggerInboundRouting(row) === "deterministic")
    ? "deterministic"
    : "conversation";
}
