import { createHash } from "node:crypto";

export type ChannelIngressExpectation = {
  id: string;
  kind: "channel";
  channel: string;
  accountId: string;
  senderIds: string[];
  conversationId?: string;
  messageType?: string;
  sampleText?: string;
};

export type WebhookIngressExpectation = {
  id: string;
  kind: "webhook";
  name: string;
  providerId?: string;
  expectedEventTypes: string[];
  requireAuth?: "path" | "hmac" | "bearer";
};

export type FlowdownIngressExpectation = ChannelIngressExpectation | WebhookIngressExpectation;

export const FlowdownIngressInputSchema = {
  type: "array",
  minItems: 1,
  items: {
    oneOf: [
      {
        type: "object",
        required: ["id", "kind", "channel", "accountId"],
        anyOf: [{ required: ["senderId"] }, { required: ["senderIds"] }],
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          kind: { const: "channel" },
          channel: { type: "string" },
          accountId: { type: "string" },
          senderId: {
            type: "string",
            description: "One expected inbound sender. May be combined with senderIds.",
          },
          senderIds: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: { type: "string" },
            description:
              'Expected inbound senders. Use ["*"] (the sole entry) to accept any sender the account\'s adapter admission policy admits; the adapter-owned allowlist still gates delivery.',
          },
          conversationId: { type: "string" },
          messageType: { type: "string" },
          sampleText: { type: "string" },
        },
      },
      {
        type: "object",
        required: ["id", "kind", "name", "expectedEventTypes"],
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          kind: { const: "webhook" },
          name: { type: "string" },
          providerId: {
            type: "string",
            description:
              "Trusted provider-runtime identity. Do not use for a generic named webhook route, which cannot observe provider identity.",
          },
          expectedEventTypes: {
            type: "array",
            minItems: 1,
            items: { type: "string" },
            description:
              'Trusted provider event types. Use ["*"] for a generic named webhook; narrower scopes require provider-runtime or adapter enforcement.',
          },
          requireAuth: {
            enum: ["path", "hmac", "bearer"],
            description:
              "Authentication the ingress runtime must enforce. Generic named-webhook activation requires path or hmac; bearer is not supported there.",
          },
        },
      },
    ],
  },
} as const;

/**
 * True when a sender set defers sender policy to the channel adapter: the flow
 * accepts any sender the account's adapter admission policy admits. The
 * adapter-owned allowlist remains the operator's gate; the wildcard only widens
 * the flow-layer contract, never actual admission.
 */
export function isWildcardSenderSet(senderIds: readonly string[]): boolean {
  return senderIds.includes("*");
}

export function parseFlowdownIngressContract(value: unknown): FlowdownIngressExpectation[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("ingress must contain at least one entry");
  }
  return value.map((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new Error(`ingress[${index}] must be an object`);
    }
    const id = requiredString(raw.id, `ingress[${index}].id`);
    if (raw.kind === "channel") {
      const senderIds = [optionalString(raw.senderId), ...stringArray(raw.senderIds)].filter(
        (entry, senderIndex, entries): entry is string => Boolean(entry) && entries.indexOf(entry) === senderIndex,
      );
      if (senderIds.length === 0) {
        throw new Error(`ingress[${index}] requires senderId or a non-empty senderIds array`);
      }
      if (senderIds.length > 100) {
        throw new Error(`ingress[${index}] accepts at most 100 expected senders`);
      }
      if (senderIds.includes("*") && senderIds.length > 1) {
        throw new Error(
          `ingress[${index}] wildcard sender "*" must be the only entry — it already covers every sender the adapter admits`,
        );
      }
      return {
        id,
        kind: "channel",
        channel: requiredString(raw.channel, `ingress[${index}].channel`).toLowerCase(),
        accountId: requiredString(raw.accountId, `ingress[${index}].accountId`),
        senderIds,
        conversationId: optionalString(raw.conversationId),
        messageType: optionalString(raw.messageType),
        sampleText: optionalString(raw.sampleText),
      };
    }
    if (raw.kind === "webhook") {
      const requireAuth = parseAuthMode(raw.requireAuth);
      if (raw.requireAuth != null && !requireAuth) {
        throw new Error(`ingress[${index}].requireAuth must be path, hmac or bearer`);
      }
      const expectedEventTypes = stringArray(raw.expectedEventTypes);
      if (expectedEventTypes.length === 0) {
        throw new Error(`ingress[${index}].expectedEventTypes must not be empty`);
      }
      return {
        id,
        kind: "webhook",
        name: requiredString(raw.name, `ingress[${index}].name`),
        providerId: optionalString(raw.providerId),
        expectedEventTypes,
        requireAuth,
      };
    }
    throw new Error(`ingress[${index}].kind must be channel or webhook`);
  });
}

export function digestFlowdownIngressContract(ingress: FlowdownIngressExpectation[]): string {
  const canonical = ingress
    .map((entry) =>
      entry.kind === "channel"
        ? {
            ...entry,
            senderIds: [...entry.senderIds].toSorted(),
          }
        : {
            ...entry,
            expectedEventTypes: [...entry.expectedEventTypes].toSorted(),
          },
    )
    .toSorted((left, right) => compareStableText(left.id, right.id));
  return createHash("sha256")
    .update(`flowdown-ingress-contract:v1\0${stableStringify(canonical)}`)
    .digest("hex");
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    .map((entry) => entry.trim())
    .filter((entry, index, entries) => entries.indexOf(entry) === index);
}

function parseAuthMode(value: unknown): "path" | "hmac" | "bearer" | undefined {
  return value === "path" || value === "hmac" || value === "bearer" ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .toSorted(([left], [right]) => compareStableText(left, right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function compareStableText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
