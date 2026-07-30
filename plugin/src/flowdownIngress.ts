import { analyseTriggerText } from "../../flowdown/lib/triggerInference.js";
import type { ParsedFlow } from "../../flowdown/lib/types.js";
import type { FlowdownIngressExpectation } from "./flowdownIngressContract.js";

const EXTERNAL_TRIGGER_TYPES = new Set(["event", "webhook", "poller"]);

export type FlowdownIngressProfile = {
  external: boolean;
  readinessRequired: boolean;
  supportedKinds: Array<"channel" | "webhook">;
  requirements: FlowdownSourceIngressRequirement[];
  unsupportedTypes: Array<"event" | "poller">;
};

export type FlowdownSourceIngressRequirement =
  | {
      kind: "channel";
      channel?: string;
      accountId?: string;
      senderIds?: string[];
      conversationId?: string;
      messageType?: string;
    }
  | {
      kind: "webhook";
      name?: string;
      providerId?: string;
      expectedEventTypes?: string[];
    };

/**
 * Whether compilation depends on live external ingress readiness.
 * Manual entry and schedules do not need channel/webhook admission checks.
 */
export function flowRequiresExternalIngress(flow: ParsedFlow): boolean {
  return classifyFlowdownIngress(flow).external;
}

/**
 * Classify only the ingress primitives the readiness tool can attest.
 * Generic events and pollers remain external, but must not be "proved" by
 * an unrelated channel or webhook report.
 */
export function classifyFlowdownIngress(flow: ParsedFlow): FlowdownIngressProfile {
  const inferred = analyseTriggerText(flow.trigger).matches;
  const declaredTypes = flow.triggers.map((trigger) => trigger.type.toLowerCase());
  const externalTypes = new Set(
    [...declaredTypes, ...inferred].filter((type) => EXTERNAL_TRIGGER_TYPES.has(type)),
  );
  const requirements = sourceIngressRequirements(flow, externalTypes);
  const supportedKinds = new Set<"channel" | "webhook">();
  const channelDeclared = requirements.some((requirement) => requirement.kind === "channel");
  const webhookDeclared = requirements.some((requirement) => requirement.kind === "webhook");
  if (channelDeclared && externalTypes.has("event")) supportedKinds.add("channel");
  if (webhookDeclared) supportedKinds.add("webhook");

  const unsupportedTypes = [...externalTypes]
    .filter((type): type is "event" | "poller" => type === "poller"
      || (type === "event" && !channelDeclared && !webhookDeclared));
  return {
    external: externalTypes.size > 0,
    readinessRequired: supportedKinds.size > 0,
    supportedKinds: [...supportedKinds].sort(),
    requirements,
    unsupportedTypes,
  };
}

/** True only when the supplied readiness contract covers every source-derived
 * channel or webhook constraint, not merely the same broad ingress kind. */
export function flowdownIngressContractCoversProfile(
  profile: FlowdownIngressProfile,
  ingress: FlowdownIngressExpectation[] | undefined,
): boolean {
  if (!profile.readinessRequired) return true;
  if (!ingress) return false;
  return profile.requirements.every((requirement) => ingress.some((entry) => {
    if (requirement.kind !== entry.kind) return false;
    if (requirement.kind === "channel" && entry.kind === "channel") {
      return matchesOptional(requirement.channel, entry.channel, true)
        && matchesOptional(requirement.accountId, entry.accountId)
        && matchesOptional(requirement.conversationId, entry.conversationId)
        && matchesOptional(requirement.messageType, entry.messageType, true)
        && (requirement.senderIds ?? []).every((senderId) => entry.senderIds.includes(senderId));
    }
    if (requirement.kind === "webhook" && entry.kind === "webhook") {
      return matchesOptional(requirement.name, entry.name, true)
        && matchesOptional(requirement.providerId, entry.providerId)
        && (requirement.expectedEventTypes ?? []).every((eventType) =>
          entry.expectedEventTypes.some((candidate) =>
            candidate.toLowerCase() === eventType.toLowerCase()));
    }
    return false;
  }));
}

function sourceIngressRequirements(
  flow: ParsedFlow,
  externalTypes: Set<string>,
): FlowdownSourceIngressRequirement[] {
  const requirements: FlowdownSourceIngressRequirement[] = [];
  for (const trigger of flow.triggers) {
    const filter = plainObject(trigger.raw.filter);
    if (isChannelEventTrigger(trigger)) {
      requirements.push({
        kind: "channel",
        channel: lowerString(trigger.raw.channel) ?? lowerString(filter.channel),
        accountId: stringValue(trigger.raw.accountId) ?? stringValue(filter.accountId),
        senderIds: stringValues(trigger.raw.senderIds, trigger.raw.from, filter.senderIds, filter.from),
        conversationId: stringValue(trigger.raw.conversationId)
          ?? stringValue(trigger.raw.chatId)
          ?? stringValue(filter.conversationId)
          ?? stringValue(filter.chatId),
        messageType: lowerString(trigger.raw.messageType) ?? lowerString(filter.messageType),
      });
    }
    if (isWebhookEventTrigger(trigger)) {
      requirements.push({
        kind: "webhook",
        name: stringValue(trigger.raw.name) ?? stringValue(filter.name),
        providerId: stringValue(trigger.raw.providerId) ?? stringValue(filter.providerId),
        expectedEventTypes: stringValues(
          trigger.raw.expectedEventTypes,
          trigger.raw.eventTypes,
          trigger.raw.events,
          filter.expectedEventTypes,
          filter.eventTypes,
          filter.events,
        ),
      });
    }
  }

  for (const requirement of flow.requires) {
    if (
      requirement.kind.toLowerCase() === "channel"
      && triggerMentions(flow.trigger, requirement.name)
    ) {
      requirements.push({ kind: "channel", channel: requirement.name.toLowerCase() });
    }
  }
  if (externalTypes.has("webhook") && !requirements.some((entry) => entry.kind === "webhook")) {
    requirements.push({ kind: "webhook" });
  }
  return deduplicateRequirements(requirements);
}

function deduplicateRequirements(
  requirements: FlowdownSourceIngressRequirement[],
): FlowdownSourceIngressRequirement[] {
  const seen = new Set<string>();
  return requirements.filter((requirement) => {
    const key = JSON.stringify(requirement);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isChannelEventTrigger(trigger: ParsedFlow["triggers"][number]): boolean {
  if (trigger.type.toLowerCase() !== "event") return false;
  const eventType = stringValue(trigger.raw.eventType)?.toLowerCase();
  const filter = plainObject(trigger.raw.filter);
  return eventType === "channel.message"
    || stringValue(trigger.raw.source)?.toLowerCase() === "channel"
    || stringValue(filter.source)?.toLowerCase() === "channel"
    || Boolean(stringValue(filter.channel));
}

function isWebhookEventTrigger(trigger: ParsedFlow["triggers"][number]): boolean {
  if (trigger.type.toLowerCase() === "webhook") return true;
  if (trigger.type.toLowerCase() !== "event") return false;
  const eventType = stringValue(trigger.raw.eventType)?.toLowerCase();
  const filter = plainObject(trigger.raw.filter);
  return eventType === "webhook.fired"
    || stringValue(trigger.raw.source)?.toLowerCase() === "webhook"
    || stringValue(filter.source)?.toLowerCase() === "webhook";
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function lowerString(value: unknown): string | undefined {
  return stringValue(value)?.toLowerCase();
}

function stringValues(...values: unknown[]): string[] | undefined {
  const entries = values.flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map((value) => value.trim())
    .filter((value, index, all) => all.indexOf(value) === index);
  return entries.length > 0 ? entries : undefined;
}

function matchesOptional(
  required: string | undefined,
  actual: string | undefined,
  caseInsensitive = false,
): boolean {
  if (required === undefined) return true;
  if (actual === undefined) return false;
  return caseInsensitive
    ? required.toLowerCase() === actual.toLowerCase()
    : required === actual;
}

function triggerMentions(trigger: string, capabilityName: string): boolean {
  const haystack = trigger.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const needle = capabilityName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return Boolean(needle) && ` ${haystack} `.includes(` ${needle} `);
}
