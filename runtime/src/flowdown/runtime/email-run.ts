import type { ExternalContentSource } from "../../security/external-content.js";
import type { FlowEventKind, FlowRun } from "../lib/types.js";
import { appendRuntimeEvent, getRun, listEvents } from "../store/runs.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** An outside source whose text a flow run can carry. */
export type FlowRunOutsideSource = "email" | "webhook";

/** Recorded on a run that takes text from the source in after it started. */
export const OUTSIDE_TEXT_INGESTED_EVENT = {
  email: "email_content_ingested",
  webhook: "webhook_content_ingested",
} as const satisfies Record<FlowRunOutsideSource, FlowEventKind>;

const OUTSIDE_SOURCES = Object.keys(OUTSIDE_TEXT_INGESTED_EVENT) as FlowRunOutsideSource[];

/**
 * The outside sources whose text a flow run (or any ancestor run it was spawned
 * from) carries. Email: triggered by an inbound email, resumed with an email
 * reply to a flow ask, or after reading a mail API through
 * `flow.runtime.credentials.request`. Webhook: started by a POST to a named
 * webhook, a signed one too (a signature proves the service, not who wrote the
 * text), or woken by one it waited for. Such flows keep their maker's origin,
 * while text sent into woken agent turns is fenced, so embedded outside text is
 * never read as the maker's word.
 */
export function flowRunOutsideSources(
  run: Pick<FlowRun, "id" | "inputs" | "parentRunId"> | null | undefined,
  readRun: (runId: string) => FlowRun | null = getRun,
): FlowRunOutsideSource[] {
  const found = new Set<FlowRunOutsideSource>();
  const visited = new Set<string>();
  let current: Pick<FlowRun, "id" | "inputs" | "parentRunId"> | null | undefined = run;
  for (let depth = 0; depth < 16 && current; depth++) {
    const { id, inputs } = current;
    if (id) {
      if (visited.has(id)) {
        break;
      }
      visited.add(id);
    }
    if (inputsIndicateEmailTrigger(inputs)) {
      found.add("email");
    }
    if (inputsIndicateWebhookTrigger(inputs)) {
      found.add("webhook");
    }
    for (const source of OUTSIDE_SOURCES) {
      if (id && !found.has(source) && runHasEvent(id, OUTSIDE_TEXT_INGESTED_EVENT[source])) {
        found.add(source);
      }
    }
    const parentId = typeof current.parentRunId === "string" ? current.parentRunId.trim() : "";
    if (!parentId || found.size === OUTSIDE_SOURCES.length) {
      break;
    }
    try {
      current = readRun(parentId);
    } catch {
      break;
    }
  }
  return OUTSIDE_SOURCES.filter((source) => found.has(source));
}

/**
 * A run that takes a child run's answer in carries what the child carried: recorded on the parent before it is given
 * the answer, so what it passes on is fenced as the child's own would be. Throws when it cannot be recorded, so the
 * caller gives no answer rather than an unmarked one.
 */
export function carryOutsideTextToParent(child: FlowRun, parentRunId: string): void {
  const known = new Set(flowRunOutsideSources(getRun(parentRunId)));
  for (const source of flowRunOutsideSources(child)) {
    if (!known.has(source)) {
      appendRuntimeEvent(
        parentRunId,
        OUTSIDE_TEXT_INGESTED_EVENT[source],
        { source: "child_run", channel: source, childRunId: child.id },
        "runtime",
      );
    }
  }
}

/** What a fence around text from these sources names as its source: the one there is, or "External" for more. */
export function fenceSourceFor(sources: readonly FlowRunOutsideSource[]): ExternalContentSource {
  return sources.length === 1 ? sources[0] : "unknown";
}

function runHasEvent(runId: string, kind: FlowEventKind): boolean {
  try {
    return listEvents({ runId, kinds: [kind], limit: 1 }).length > 0;
  } catch {
    return false;
  }
}

/** The webhook ingress writes this on every run it starts (`webhookIngress.ts`). */
function inputsIndicateWebhookTrigger(inputs: unknown): boolean {
  return isPlainObject(inputs) && isPlainObject(inputs.trigger) && inputs.trigger.kind === "webhook";
}

function inputsIndicateEmailTrigger(inputs: unknown): boolean {
  if (!isPlainObject(inputs)) {
    return false;
  }
  const trigger = isPlainObject(inputs.trigger) ? inputs.trigger : null;
  const declaration = trigger && isPlainObject(trigger.declaration) ? trigger.declaration : null;
  const payload = isPlainObject(inputs.payload) ? inputs.payload : null;
  const payloadMessage = payload && isPlainObject(payload.message) ? payload.message : null;

  const channels = [declaration?.channel, trigger?.channel, payload?.channel, payloadMessage?.channel];
  if (channels.some((value) => typeof value === "string" && value.trim().toLowerCase() === "email")) {
    return true;
  }
  const providers = [declaration?.providerId, trigger?.providerId];
  return providers.some(
    (value) => typeof value === "string" && value.trim().toLowerCase().startsWith("channel-message-email-"),
  );
}
