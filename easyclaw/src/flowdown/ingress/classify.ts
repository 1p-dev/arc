import { analyseTriggerText } from "../lib/triggerInference.js";
import type { ParsedFlow } from "../lib/types.js";
import { type FlowdownIngressExpectation, isWildcardSenderSet } from "./contract.js";

const EXTERNAL_TRIGGER_TYPES = new Set(["event", "webhook", "poller"]);

// FLOW.md uses business prose, so modern flows do not carry channel ids or
// trigger JSON. These patterns translate unambiguous transport wording into
// the canonical channel id that the readiness gate can verify. They are
// language aliases, not an availability allowlist.
const PROSE_CHANNEL_PATTERNS: ReadonlyArray<{
  channel: string;
  pattern: RegExp;
}> = [
  {
    channel: "email",
    pattern:
      /\b(?:e-?mail|gmail|imap|mailbox)\b|\b(?:outlook|microsoft\s+365)\s+(?:mail|message|inbox)\b|\b(?:mail|message|inbox)\s+(?:from|in|via)\s+(?:outlook|microsoft\s+365)\b/i,
  },
  { channel: "telegram", pattern: /\btelegram\b/i },
  { channel: "whatsapp", pattern: /\bwhats\s*app\b/i },
  { channel: "slack", pattern: /\bslack\b/i },
  { channel: "discord", pattern: /\bdiscord\b/i },
  { channel: "irc", pattern: /\birc\b/i },
  {
    channel: "signal",
    pattern:
      /\bsignal\s+(?:app|message|chat|notification)\b|\b(?:message|chat|notification)\s+(?:from|on|via)\s+signal\b/i,
  },
  { channel: "imessage", pattern: /\bimessage\b|\bapple\s+messages?\b/i },
  {
    channel: "line",
    pattern:
      /\bline\s+(?:app|message|chat|notification)\b|\b(?:message|chat|notification)\s+(?:from|on|via)\s+line\b/i,
  },
  { channel: "googlechat", pattern: /\bgoogle\s+chat\b/i },
  {
    channel: "msteams",
    pattern:
      /\b(?:(?:microsoft|ms)\s+teams|teams\s+(?:message|chat|notification)|(?:message|chat|notification)\s+(?:from|on|via)\s+(?:microsoft\s+)?teams)\b/i,
  },
  { channel: "webchat", pattern: /\bweb\s*chat\b|\bwebchat\b/i },
  {
    channel: "matrix",
    pattern:
      /\bmatrix\s+(?:room|message|chat|notification)\b|\b(?:message|chat|notification)\s+(?:from|on|via)\s+matrix\b/i,
  },
  { channel: "mattermost", pattern: /\bmattermost\b/i },
  { channel: "voice-call", pattern: /\b(?:phone|voice)\s+call\b/i },
  { channel: "zalo", pattern: /\bzalo\b/i },
];

const GENERIC_CHANNEL_TRIGGER_PATTERN =
  /\b(?:message|chat|inbox|mailbox|reply|direct\s+message|dm)\b/i;
const EVENT_CUE_PATTERN =
  /\b(?:arriv(?:e|es|ed|ing|al)|receiv(?:e|es|ed|ing)|receipt|created|updated|changed)\b/gi;
const ACTIVATION_CONDITION_PATTERN =
  /\b(?:when(?:ever)?|once|after|upon|if|as\s+soon\s+as|on\s+(?:receipt|receiving|arrival)\s+of)\b/i;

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

  const unsupportedTypes = [...externalTypes].filter(
    (type): type is "event" | "poller" =>
      type === "poller" || (type === "event" && !channelDeclared && !webhookDeclared),
  );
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
  return profile.requirements.every((requirement) =>
    ingress.some((entry) => {
      if (requirement.kind !== entry.kind) return false;
      if (requirement.kind === "channel" && entry.kind === "channel") {
        // An unresolved transport must return to interactive pre-flight. Letting
        // any concrete account satisfy it can authorise the wrong adapter.
        return (
          requirement.channel !== undefined &&
          matchesOptional(requirement.channel, entry.channel, true) &&
          matchesOptional(requirement.accountId, entry.accountId) &&
          matchesOptional(requirement.conversationId, entry.conversationId) &&
          matchesOptional(requirement.messageType, entry.messageType, true) &&
          (isWildcardSenderSet(entry.senderIds) ||
            (requirement.senderIds ?? []).every((senderId) => entry.senderIds.includes(senderId)))
        );
      }
      if (requirement.kind === "webhook" && entry.kind === "webhook") {
        return (
          matchesOptional(requirement.name, entry.name, true) &&
          matchesOptional(requirement.providerId, entry.providerId) &&
          (requirement.expectedEventTypes ?? []).every((eventType) =>
            entry.expectedEventTypes.some(
              (candidate) => candidate.toLowerCase() === eventType.toLowerCase(),
            ),
          )
        );
      }
      return false;
    }),
  );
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
        senderIds: stringValues(
          trigger.raw.senderIds,
          trigger.raw.from,
          filter.senderIds,
          filter.from,
        ),
        conversationId:
          stringValue(trigger.raw.conversationId) ??
          stringValue(trigger.raw.chatId) ??
          stringValue(filter.conversationId) ??
          stringValue(filter.chatId),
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
      requirement.kind.toLowerCase() === "channel" &&
      triggerMentions(flow.trigger, requirement.name)
    ) {
      requirements.push({ kind: "channel", channel: requirement.name.toLowerCase() });
    }
  }
  if (
    externalTypes.has("event") &&
    !requirements.some((entry) => entry.kind === "channel" || entry.kind === "webhook")
  ) {
    const requirement = proseChannelRequirement(flow.trigger);
    if (requirement) requirements.push(requirement);
  }
  if (externalTypes.has("webhook") && !requirements.some((entry) => entry.kind === "webhook")) {
    requirements.push({ kind: "webhook" });
  }
  return deduplicateRequirements(requirements);
}

function proseChannelRequirement(trigger: string): FlowdownSourceIngressRequirement | null {
  const clause = activationClause(trigger);
  const channels = PROSE_CHANNEL_PATTERNS.map(({ channel, pattern }) => {
    const match = pattern.exec(clause);
    return match
      ? {
          channel,
          index: match.index,
          distance: distanceToEventCue(clause, match.index, match[0].length),
        }
      : null;
  })
    .filter(
      (entry): entry is { channel: string; index: number; distance: number } => entry !== null,
    )
    .sort((left, right) => left.distance - right.distance || left.index - right.index);
  if (channels[0]) {
    return { kind: "channel", channel: channels[0].channel };
  }
  return GENERIC_CHANNEL_TRIGGER_PATTERN.test(clause) ? { kind: "channel" } : null;
}

function activationClause(trigger: string): string {
  const lines = trigger
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*]\s+/, ""))
    .filter(Boolean);
  const eventLine =
    lines.find((line) => analyseTriggerText(line).matches.includes("event")) ?? lines[0] ?? trigger;
  const conditional = ACTIVATION_CONDITION_PATTERN.exec(eventLine);
  const activationText =
    conditional && conditional.index > 0 ? eventLine.slice(conditional.index) : eventLine;
  return activationText.split(/[,;.](?:\s|$)/, 1)[0]?.trim() ?? activationText;
}

function distanceToEventCue(clause: string, index: number, length: number): number {
  const centre = index + length / 2;
  const cueIndexes = [...clause.matchAll(EVENT_CUE_PATTERN)].map((match) => match.index);
  return cueIndexes.length > 0
    ? Math.min(...cueIndexes.map((cueIndex) => Math.abs(cueIndex - centre)))
    : index;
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
  return (
    eventType === "channel.message" ||
    stringValue(trigger.raw.source)?.toLowerCase() === "channel" ||
    stringValue(filter.source)?.toLowerCase() === "channel" ||
    Boolean(stringValue(filter.channel))
  );
}

function isWebhookEventTrigger(trigger: ParsedFlow["triggers"][number]): boolean {
  if (trigger.type.toLowerCase() === "webhook") return true;
  if (trigger.type.toLowerCase() !== "event") return false;
  const eventType = stringValue(trigger.raw.eventType)?.toLowerCase();
  const filter = plainObject(trigger.raw.filter);
  return (
    eventType === "webhook.fired" ||
    stringValue(trigger.raw.source)?.toLowerCase() === "webhook" ||
    stringValue(filter.source)?.toLowerCase() === "webhook"
  );
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function lowerString(value: unknown): string | undefined {
  return stringValue(value)?.toLowerCase();
}

function stringValues(...values: unknown[]): string[] | undefined {
  const entries = values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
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
  return caseInsensitive ? required.toLowerCase() === actual.toLowerCase() : required === actual;
}

function triggerMentions(trigger: string, capabilityName: string): boolean {
  const haystack = trigger
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const needle = capabilityName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return Boolean(needle) && ` ${haystack} `.includes(` ${needle} `);
}
