/**
 * The phone line registry service: mint a line (its key, its row, its webhook
 * subscription), remove one, and re-arm the in-memory webhook callbacks at
 * boot. The tool (agents/tools/phone-line-tool.ts) is a thin caller of this.
 */
import { randomBytes } from "node:crypto";
import {
  listRegisteredCallbacks,
  registerSubscriptionCallback,
  unregisterCallbacksWithPrefix,
} from "../../flowdown/ingress/subscription-consumers.js";
import {
  listSubscriptions,
  registerSubscription,
  unregisterSubscriptionsByOwnerTag,
} from "../../flowdown/ingress/subscriptions.js";
import { type ApiKeyScope, createApiKey, listApiKeys, revokeApiKey } from "../../gateway/api-keys-store.js";
import { webhookPublicBaseUrl } from "../../gateway/webhook-create.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listRecipeActions, normalizeControlRecipe, PHONE_LINE_CONTROL_ACTIONS } from "./control.js";
import {
  DEFAULT_PHONE_LINE_MODE,
  deletePhoneLine,
  getPhoneLine,
  insertPhoneLine,
  isPhoneLineMode,
  listPhoneLines,
  PHONE_LINE_MODES,
  type PhoneLineMode,
  type PhoneLineRecord,
} from "./line-store.js";
import { handlePhoneLineWebhook } from "./webhook.js";

const log = createSubsystemLogger("phone-lines");

/** The api-keys scope a line key carries. The direct /v1 endpoint accepts this scope, and only this scope, as a line. */
export const PHONE_LINE_API_KEY_SCOPE: ApiKeyScope = "phone-line";

/** The setup skill the tool routes the operator to. Settled with Lane B, 2026-09-03. */
export const PHONE_LINE_SKILL = "phone-lines";

/** The call metadata key an outbound call carries its prepare token under. */
export const CALL_TOKEN_METADATA_KEY = "callToken";

/** Three minutes: the idle lease on every turn and the window a prepared call has to connect. */
export const PHONE_CALL_IDLE_LEASE_MS = 3 * 60_000;

export const NO_PUBLIC_URL_MESSAGE =
  "EASY_PUBLIC_URL is not configured on this instance, so a phone line would have no public /v1 or /webhooks address. That is an instance setting for whoever administers it; it cannot be fixed from your machine.";

export function noPhoneLineMessage(agentId: string): string {
  return `No phone line is registered for agent "${agentId}", so it cannot make or take telephone calls yet. Load the "${PHONE_LINE_SKILL}" skill to set one up; it needs an account with a telephony provider and a number on that account.`;
}

export function phoneLineWebhookCallbackId(lineId: string): string {
  return `phone-line:${lineId}`;
}

export function phoneLineOwnerTag(lineId: string): string {
  return `phone-line:${lineId}`;
}

/** The two URLs a provider is given, or undefined when the instance has no public address. */
export function phoneLineUrls(lineId: string): { modelUrl: string; webhookUrl: string } | undefined {
  const base = webhookPublicBaseUrl();
  if (!base) {
    return undefined;
  }
  return { modelUrl: `${base}/v1`, webhookUrl: `${base}/webhooks/${lineId}` };
}

function cleanNumbers(value: unknown, label: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be a list of numbers.`);
  }
  const numbers: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`${label} must be a list of numbers.`);
    }
    const trimmed = item.trim();
    if (trimmed && !numbers.includes(trimmed)) {
      numbers.push(trimmed);
    }
  }
  return numbers;
}

export type RegisterPhoneLineInput = {
  agentId: string;
  provider: string;
  mode?: unknown;
  name?: string;
  numbers?: unknown;
  operatorNumbers?: unknown;
  control?: unknown;
};

export type PhoneLineReceipt = {
  line: PhoneLineRecord;
  /** The line key, shown once. */
  token: string;
  modelUrl: string;
  webhookUrl: string;
  /** Shown once with the key; the provider presents it on webhook events. */
  webhookSecret: string;
};

function armWebhookCallback(lineId: string): void {
  registerSubscriptionCallback(phoneLineWebhookCallbackId(lineId), async (args) => {
    await handlePhoneLineWebhook({ line: getPhoneLine(lineId), lineId, args });
  });
}

/**
 * Mint a line: the key, the row, the webhook subscription and its callback.
 * Fails closed before anything is written when the instance has no public
 * URL, and revokes the key if the row cannot be stored, so a failed
 * registration leaves no key behind.
 */
export function registerPhoneLine(input: RegisterPhoneLineInput): PhoneLineReceipt {
  const agentId = input.agentId.trim();
  if (!agentId) {
    throw new Error("A line is scoped to an agent; agentId is required.");
  }
  const provider = input.provider.trim();
  if (!provider) {
    throw new Error("provider is required: the telephony platform the line lives on, for example vapi.");
  }
  const mode: PhoneLineMode = input.mode === undefined ? DEFAULT_PHONE_LINE_MODE : (input.mode as PhoneLineMode);
  if (!isPhoneLineMode(mode)) {
    throw new Error(`mode must be one of ${PHONE_LINE_MODES.join(", ")}.`);
  }
  const numbers = cleanNumbers(input.numbers, "numbers");
  const operatorNumbers = cleanNumbers(input.operatorNumbers, "operatorNumbers");
  const control = input.control === undefined ? undefined : normalizeControlRecipe(input.control);
  if (input.control !== undefined && !control) {
    throw new Error(
      `control must be { url, headers?, actions: { ${PHONE_LINE_CONTROL_ACTIONS.join(" | ")} } } with string headers.`,
    );
  }
  const lineId = `line_${randomBytes(6).toString("hex")}`;
  const urls = phoneLineUrls(lineId);
  if (!urls) {
    throw new Error(NO_PUBLIC_URL_MESSAGE);
  }

  const key = createApiKey({
    name: `phone line ${lineId} (${agentId}${input.name?.trim() ? `, ${input.name.trim()}` : ""})`,
    scopes: [PHONE_LINE_API_KEY_SCOPE],
  });
  const webhookSecret = randomBytes(24).toString("base64url");
  const now = Date.now();
  const line: PhoneLineRecord = {
    lineId,
    agentId,
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    provider,
    mode,
    numbers,
    operatorNumbers,
    ...(control ? { control } : {}),
    apiKeyId: key.record.id,
    keyPrefix: key.record.keyPrefix,
    webhookSecret,
    createdAt: now,
    updatedAt: now,
  };
  try {
    insertPhoneLine(line);
  } catch (error) {
    revokeApiKey(key.record.id);
    throw error;
  }
  registerSubscription({
    eventType: "webhook.fired",
    filter: { name: lineId },
    consumer: { kind: "callback", id: phoneLineWebhookCallbackId(lineId) },
    ownerTag: phoneLineOwnerTag(lineId),
  });
  armWebhookCallback(lineId);
  log.info(`phone line ${lineId} registered for agent ${agentId} (${provider}, ${mode})`);
  return { line, token: key.token, modelUrl: urls.modelUrl, webhookUrl: urls.webhookUrl, webhookSecret };
}

/** Revoke the key, drop the webhook subscription and its callback, delete the row. */
export function removePhoneLine(lineId: string): { removed: boolean; line?: PhoneLineRecord } {
  const line = getPhoneLine(lineId);
  if (!line) {
    return { removed: false };
  }
  revokeApiKey(line.apiKeyId);
  unregisterSubscriptionsByOwnerTag(phoneLineOwnerTag(lineId));
  unregisterCallbacksWithPrefix(phoneLineWebhookCallbackId(lineId));
  deletePhoneLine(lineId);
  log.info(`phone line ${lineId} removed (agent ${line.agentId})`);
  return { removed: true, line };
}

/**
 * Boot: the subscription rows persist, the callbacks do not. Re-arm one per
 * registered line so the ingress can deliver again after a restart.
 */
export function installPhoneLineWebhooks(): number {
  const lines = listPhoneLines();
  for (const line of lines) {
    armWebhookCallback(line.lineId);
  }
  if (lines.length > 0) {
    log.info(`phone lines: ${lines.length} webhook callback(s) armed`);
  }
  return lines.length;
}

export type PhoneLineCheck = { check: string; ok: boolean; detail: string };

/** What `phone_line test` reports: the line's plumbing on this instance, checked one item at a time. */
export function checkPhoneLine(line: PhoneLineRecord): { ok: boolean; checks: PhoneLineCheck[] } {
  const checks: PhoneLineCheck[] = [];
  const urls = phoneLineUrls(line.lineId);
  checks.push({
    check: "public URL",
    ok: Boolean(urls),
    detail: urls ? `${urls.modelUrl} and ${urls.webhookUrl}` : NO_PUBLIC_URL_MESSAGE,
  });
  const now = Date.now();
  const key = listApiKeys().find((record) => record.id === line.apiKeyId);
  const keyActive = Boolean(key && key.revokedAt === null && (key.expiresAt === null || key.expiresAt > now));
  checks.push({
    check: "line key",
    ok: keyActive,
    detail: key
      ? keyActive
        ? `${key.keyPrefix}… active, scope ${key.scopes.join(",")}, used ${key.useCount} time(s)`
        : `${key.keyPrefix}… revoked or expired; register a new line`
      : "the key row is missing; register a new line",
  });
  let subscribed = false;
  try {
    subscribed = listSubscriptions({ eventType: "webhook.fired", enabledOnly: true }).some(
      (row) => (row.filter as { name?: unknown }).name === line.lineId,
    );
  } catch {
    subscribed = false;
  }
  checks.push({
    check: "webhook subscription",
    ok: subscribed,
    detail: subscribed
      ? `/webhooks/${line.lineId} is registered on the ingress`
      : "no ingress subscription for this line",
  });
  const armed = listRegisteredCallbacks().includes(phoneLineWebhookCallbackId(line.lineId));
  checks.push({
    check: "webhook callback",
    ok: armed,
    detail: armed
      ? "armed in this process"
      : "not armed in this process; a restart re-arms it, or register the line again",
  });
  const actions = listRecipeActions(line.control);
  const missing = PHONE_LINE_CONTROL_ACTIONS.filter((action) => !actions.includes(action));
  checks.push({
    check: "control recipe",
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? `say, add-message and end are all defined`
        : line.control
          ? `missing action(s): ${missing.join(", ")}; live control of those is unavailable`
          : "no recipe stored; live control (say, add-message, end) is unavailable",
  });
  return { ok: checks.every((check) => check.ok), checks };
}
