import { normalizeLegacySecretRef } from "../../canon/legacy-names.js";
import type { VaultRef } from "../../vault/types.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import { type WebhookIngressExpectation } from "./contract.js";

export function webhookSubscriptionName(subscription: FlowTriggerSubscription): string | null {
  const declaration = subscription.declaration ?? {};
  const filter = plainObject(declaration.filter);
  return firstString(filter.name, declaration.name) ?? null;
}

/**
 * The generic `/webhooks/:name` route has no trusted provider or external
 * event-type identity. It may dispatch only a name-bound transport trigger
 * whose scope does not claim either of those guarantees.
 */
export function genericWebhookSubscriptionCanDispatch(subscription: FlowTriggerSubscription, name: string): boolean {
  const declaration = subscription.declaration ?? {};
  const filter = plainObject(declaration.filter);
  const eventType = firstString(declaration.eventType)?.toLowerCase();
  if (
    (subscription.type !== "event" && subscription.type !== "webhook") ||
    eventType !== "webhook.fired" ||
    webhookSubscriptionName(subscription) !== name
  ) {
    return false;
  }
  if (firstString(declaration.providerId, declaration.provider, filter.providerId, filter.provider)) {
    return false;
  }
  const scopedEventTypes = externalEventScope(declaration, filter);
  return scopedEventTypes.every((value) => value === "*");
}

/** Match only contracts the actual dispatch path can enforce. */
export function webhookSubscriptionCoveredByIngressExpectation(
  subscription: FlowTriggerSubscription,
  expectation: WebhookIngressExpectation,
): boolean {
  const name = webhookSubscriptionName(subscription);
  if (!name || name === "*" || name !== expectation.name) {
    return false;
  }

  if (isGenericWebhookTransport(subscription)) {
    if (!genericWebhookSubscriptionCanDispatch(subscription, expectation.name)) {
      return false;
    }
    if (expectation.providerId) {
      return false;
    }
    if (expectation.expectedEventTypes.length === 0 || expectation.expectedEventTypes.some((value) => value !== "*")) {
      return false;
    }
    const authMode = genericWebhookAuthMode(subscription);
    return Boolean(expectation.requireAuth) && expectation.requireAuth === authMode;
  }

  if (!isProviderBackedWebhook(subscription)) {
    return false;
  }
  const declaration = subscription.declaration ?? {};
  const providerId = firstString(declaration.providerId);
  if (!expectation.providerId || providerId !== expectation.providerId || providerId === "*") {
    return false;
  }
  const declaredEventTypes = providerRuntimeEventScope(declaration);
  if (declaredEventTypes.length === 0 || declaredEventTypes.includes("*")) {
    return false;
  }
  if (expectation.expectedEventTypes.includes("*")) {
    return true;
  }
  const expected = new Set(expectation.expectedEventTypes.map((value) => value.toLowerCase()));
  return declaredEventTypes.every((value) => expected.has(value.toLowerCase()));
}

function isGenericWebhookTransport(subscription: FlowTriggerSubscription): boolean {
  return firstString(subscription.declaration.eventType)?.toLowerCase() === "webhook.fired";
}

function isProviderBackedWebhook(subscription: FlowTriggerSubscription): boolean {
  const declaration = subscription.declaration ?? {};
  const filter = plainObject(declaration.filter);
  const source = firstString(declaration.source, filter.source)?.toLowerCase();
  return subscription.type === "webhook" || source === "webhook";
}

function genericWebhookAuthMode(subscription: FlowTriggerSubscription): "path" | "hmac" | null {
  const declaration = subscription.declaration ?? {};
  if (declaration.signingSecretRef !== undefined) {
    return webhookSigningVaultRef(declaration.signingSecretRef) ? "hmac" : null;
  }
  if (typeof declaration.signingSecretEnv === "string") {
    return null;
  }
  return "path";
}

function externalEventScope(declaration: Record<string, unknown>, filter: Record<string, unknown>): string[] {
  return uniqueStrings(
    filter.expectedEventTypes,
    filter.eventTypes,
    filter.events,
    filter.eventType,
    declaration.expectedEventTypes,
    declaration.eventTypes,
    declaration.events,
  );
}

/** Mirrors flowProviderRuntime: eventType takes precedence over eventTypes. */
function providerRuntimeEventScope(declaration: Record<string, unknown>): string[] {
  const eventType = firstString(declaration.eventType);
  if (eventType && eventType.toLowerCase() !== "webhook.fired") {
    return [eventType];
  }
  return uniqueStrings(declaration.eventTypes);
}

/**
 * A declaration's `signingSecretRef` as this build reads it, or null when it is
 * not a native Vault ref. Read through the legacy registry: a flow compiled
 * before the rename carries a ref with an old provider (`LEGACY_REF_PROVIDERS`)
 * in its declaration, which stays as compiled because the trigger id is hashed
 * over it, so the ref is normalized where it is read and nowhere else. The
 * ingress verifies with this ref and a grant request is checked against it.
 */
export function webhookSigningVaultRef(configured: unknown): VaultRef | null {
  const value = normalizeLegacySecretRef(configured);
  if (!isPlainObject(value)) {
    return null;
  }
  if (Object.keys(value).some((key) => !["source", "provider", "id"].includes(key))) {
    return null;
  }
  return value.source === "vault" && value.provider === "player-one" && typeof value.id === "string" && value.id.trim()
    ? { source: "vault", provider: "player-one", id: value.id.trim() }
    : null;
}

function uniqueStrings(...values: unknown[]): string[] {
  return values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map((value) => value.trim().toLowerCase())
    .filter((value, index, all) => all.indexOf(value) === index);
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && Boolean(value.trim()))?.trim();
}

function plainObject(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
