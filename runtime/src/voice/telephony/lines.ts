/**
 * The phone line registry service: mint a line (its key, its row, its webhook
 * subscription), remove one, and re-arm the in-memory webhook callbacks at
 * boot. The tool (agents/tools/phone-line-tool.ts) is a thin caller of this.
 */
import { randomBytes } from "node:crypto";
import type { ApiKeyScope } from "../../canon/api-key-scopes.js";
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
import { createApiKey, listApiKeys, revokeApiKey } from "../../gateway/api-keys-store.js";
import { webhookPublicBaseUrl } from "../../gateway/webhook-create.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { classifySessionKeyShape, normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { listRecipeActions, normalizeControlRecipe, PHONE_LINE_CONTROL_ACTIONS } from "./control.js";
import {
  DEFAULT_PHONE_LINE_MODE,
  deletePhoneLine,
  getPhoneLine,
  insertPhoneLine,
  isPhoneLineCallerChats,
  isPhoneLineMode,
  listPhoneLines,
  needsReregistration,
  PHONE_LINE_BINDING_MAIN,
  PHONE_LINE_BINDING_PER_CALL,
  PHONE_LINE_CALLER_CHATS,
  PHONE_LINE_MODES,
  type PhoneLineBinding,
  type PhoneLineCallerChats,
  type PhoneLineMode,
  type PhoneLineRecord,
  REREGISTER_MESSAGE,
  updatePhoneLineSettings,
} from "./line-store.js";
import { PHONE_NUMBER_FORM, toE164 } from "./phone-number.js";
import { deletePhoneLineSecrets, mintPhoneLineSecret, type MintedPhoneLineSecret } from "./secrets.js";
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
  "PLAYER_ONE_PUBLIC_URL is not configured on this instance, so a phone line would have no public /v1 or /webhooks address. That is an instance setting for whoever administers it; it cannot be fixed from your machine.";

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

/** Every stored number is E.164 (phone-number.ts), so a provider's caller ID compares with it as typed nowhere. */
function cleanNumbers(value: unknown, label: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be a list of telephone numbers.`);
  }
  const numbers: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`${label} must be a list of telephone numbers.`);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const e164 = toE164(trimmed);
    if (!e164) {
      throw new Error(
        `${label}: "${trimmed}" is not a telephone number in ${PHONE_NUMBER_FORM}. A number without its country code would never match a caller.`,
      );
    }
    if (!numbers.includes(e164)) {
      numbers.push(e164);
    }
  }
  return numbers;
}

/** The caller-chat policy as given, or nothing for the default. */
function cleanCallerChats(value: unknown): PhoneLineCallerChats | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (!isPhoneLineCallerChats(value)) {
    throw new Error(`callerChats must be one of ${PHONE_LINE_CALLER_CHATS.join(", ")}.`);
  }
  return value;
}

/**
 * Number bindings as given: each number E.164, each chat `main`, `per-call`
 * or a session key of this agent (another agent's chat is refused, as is
 * a number bound twice). An empty list is no bindings.
 */
function cleanBindings(value: unknown, agentId: string): PhoneLineBinding[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(
      'bindings must be a list of { "number": "+442079460123", "chat": "main" | "per-call" | "<session key>" }.',
    );
  }
  const bindings: PhoneLineBinding[] = [];
  for (const item of value) {
    const record = item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
    const rawNumber = typeof record?.number === "string" ? record.number.trim() : "";
    const chat = typeof record?.chat === "string" ? record.chat.trim() : "";
    if (!rawNumber || !chat) {
      throw new Error(
        'bindings must be a list of { "number": "+442079460123", "chat": "main" | "per-call" | "<session key>" }.',
      );
    }
    const number = toE164(rawNumber);
    if (!number) {
      throw new Error(`bindings: "${rawNumber}" is not a telephone number in ${PHONE_NUMBER_FORM}.`);
    }
    if (bindings.some((binding) => binding.number === number)) {
      throw new Error(`bindings: ${number} is bound twice; one chat per number.`);
    }
    const ownAgent = normalizeAgentId(agentId);
    const isOwnChat =
      chat === PHONE_LINE_BINDING_MAIN ||
      chat === PHONE_LINE_BINDING_PER_CALL ||
      (classifySessionKeyShape(chat) === "agent" && resolveAgentIdFromSessionKey(chat) === ownAgent);
    if (!isOwnChat) {
      throw new Error(
        `bindings: chat "${chat}" is not one of agent "${ownAgent}"'s chats; use "${PHONE_LINE_BINDING_MAIN}", "${PHONE_LINE_BINDING_PER_CALL}" or one of its session keys.`,
      );
    }
    bindings.push({ number, chat });
  }
  return bindings.length ? bindings : undefined;
}

/** The provider's "speak the buffered text now" token, when it has one: a short string, or nothing. */
const FLUSH_TOKEN_MAX_CHARS = 64;

function cleanFlushToken(value: unknown): string | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    return undefined;
  }
  const token = typeof value === "string" ? value.trim() : "";
  if (!token || token.length > FLUSH_TOKEN_MAX_CHARS) {
    throw new Error(
      "flushToken must be a short string: the provider's own token for speaking buffered text at once (Vapi: <flush />).",
    );
  }
  return token;
}

export type RegisterPhoneLineInput = {
  agentId: string;
  /** The chat's project: the vault items that hold the line's secrets belong to the agent there. */
  projectId: string;
  provider: string;
  mode?: unknown;
  name?: string;
  numbers?: unknown;
  operatorNumbers?: unknown;
  control?: unknown;
  /** The provider's flush token (Vapi: `<flush />`), written after each closed say block on the call's stream. */
  flushToken?: unknown;
  /** Where an unbound caller's words go: `per-caller` (the default) or `per-call`. */
  callerChats?: unknown;
  /** Number-to-chat rules, checked before the policy. */
  bindings?: unknown;
};

/**
 * What register hands back. No field carries a secret value: the key and the
 * webhook secret are vault items, named here by reference, and the key shows
 * only its masked prefix.
 */
export type PhoneLineReceipt = {
  line: PhoneLineRecord;
  modelUrl: string;
  webhookUrl: string;
  key: MintedPhoneLineSecret & { prefix: string };
  webhookSecret: MintedPhoneLineSecret;
};

function armWebhookCallback(lineId: string): void {
  registerSubscriptionCallback(phoneLineWebhookCallbackId(lineId), async (args) => {
    await handlePhoneLineWebhook({ line: getPhoneLine(lineId), lineId, args });
  });
}

/**
 * Mint a line: the key and the webhook secret straight into the vault, the
 * row (item ids only), the webhook subscription and its callback. Fails
 * closed before anything is written when the instance has no public URL or
 * the chat has no project, and revokes the key if anything after the mint
 * fails, so a failed registration leaves no usable key behind.
 */
export async function registerPhoneLine(input: RegisterPhoneLineInput): Promise<PhoneLineReceipt> {
  const agentId = input.agentId.trim();
  if (!agentId) {
    throw new Error("A line is scoped to an agent; agentId is required.");
  }
  const projectId = input.projectId?.trim();
  if (!projectId) {
    throw new Error(
      "register needs an active project: the line's secrets become vault items owned by this agent there.",
    );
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
  const flushToken = cleanFlushToken(input.flushToken);
  const callerChats = cleanCallerChats(input.callerChats);
  const bindings = cleanBindings(input.bindings, agentId);
  const lineId = `line_${randomBytes(6).toString("hex")}`;
  const urls = phoneLineUrls(lineId);
  if (!urls) {
    throw new Error(NO_PUBLIC_URL_MESSAGE);
  }

  const key = createApiKey({
    name: `phone line ${lineId} (${agentId}${input.name?.trim() ? `, ${input.name.trim()}` : ""})`,
    scopes: [PHONE_LINE_API_KEY_SCOPE],
  });
  let minted: { key: MintedPhoneLineSecret; webhookSecret: MintedPhoneLineSecret };
  try {
    const label = input.name?.trim() ? `${input.name.trim()} (${lineId})` : lineId;
    minted = {
      key: await mintPhoneLineSecret({
        lineId,
        agentId,
        projectId,
        role: "key",
        value: key.token,
        title: `Phone line ${label}: line key`,
        description: `The bearer the telephony provider (${provider}) presents on /v1/chat/completions for this line. Hand it over with player-one-vault; never print it.`,
      }),
      webhookSecret: await mintPhoneLineSecret({
        lineId,
        agentId,
        projectId,
        role: "webhook-secret",
        value: randomBytes(24).toString("base64url"),
        title: `Phone line ${label}: webhook secret`,
        description: `Presented by the provider (${provider}) on end-of-call events to /webhooks/${lineId}.`,
      }),
    };
  } catch (error) {
    revokeApiKey(key.record.id);
    throw error;
  }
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
    ...(flushToken ? { flushToken } : {}),
    ...(callerChats ? { callerChats } : {}),
    ...(bindings ? { bindings } : {}),
    projectId,
    apiKeyId: key.record.id,
    keyPrefix: key.record.keyPrefix,
    keyVaultItemId: minted.key.ref.id,
    webhookSecretVaultItemId: minted.webhookSecret.ref.id,
    legacyPlaintextSecret: false,
    createdAt: now,
    updatedAt: now,
  };
  try {
    insertPhoneLine(line);
  } catch (error) {
    revokeApiKey(key.record.id);
    await deletePhoneLineSecrets({ lineId, agentId, itemIds: [minted.key.ref.id, minted.webhookSecret.ref.id] });
    throw error;
  }
  registerSubscription({
    eventType: "webhook.fired",
    filter: { name: lineId },
    consumer: { kind: "callback", id: phoneLineWebhookCallbackId(lineId) },
    ownerTag: phoneLineOwnerTag(lineId),
  });
  armWebhookCallback(lineId);
  log.info(`phone line ${lineId} registered for agent ${agentId} (${provider}, ${mode}); secrets in vault`);
  return {
    line,
    modelUrl: urls.modelUrl,
    webhookUrl: urls.webhookUrl,
    key: { ...minted.key, prefix: `${key.record.keyPrefix}…` },
    webhookSecret: minted.webhookSecret,
  };
}

export const PHONE_LINE_UPDATABLE_FIELDS = [
  "name",
  "mode",
  "numbers",
  "operatorNumbers",
  "control",
  "flushToken",
  "callerChats",
  "bindings",
] as const;
export type PhoneLineUpdatableField = (typeof PHONE_LINE_UPDATABLE_FIELDS)[number];

/** What update cannot touch: changing any of these means removing the line and registering it again. */
export const PHONE_LINE_FIXED_FIELDS = ["lineId", "agentId", "provider", "key", "webhookSecret"] as const;

export type UpdatePhoneLineInput = {
  lineId: string;
  /** A field given replaces the stored one; `null` clears name, control or flushToken; absent leaves it alone. */
  name?: unknown;
  mode?: unknown;
  numbers?: unknown;
  operatorNumbers?: unknown;
  control?: unknown;
  flushToken?: unknown;
  callerChats?: unknown;
  /** Replaces the whole list; an empty list or `null` clears it. */
  bindings?: unknown;
};

/**
 * Change a line's settings in place. The key, the webhook secret, the line
 * id, the agent and the provider stay, so the provider keeps working with
 * what it was given (mai's line took the flush token this way rather than
 * through a new key, 2026-09-04). Every field is validated exactly as
 * register validates it, and nothing is re-armed: the subscription and its
 * callback key on the line id, which does not change.
 */
export function updatePhoneLine(input: UpdatePhoneLineInput): {
  line: PhoneLineRecord;
  changed: PhoneLineUpdatableField[];
} {
  const current = getPhoneLine(input.lineId);
  if (!current) {
    throw new Error(`No phone line "${input.lineId}" is registered.`);
  }
  const next: PhoneLineRecord = { ...current };
  const changed: PhoneLineUpdatableField[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const apply = <K extends PhoneLineUpdatableField>(field: K, value: PhoneLineRecord[K] | undefined) => {
    if (same(current[field], value)) {
      return;
    }
    if (value === undefined) {
      delete next[field];
    } else {
      next[field] = value;
    }
    changed.push(field);
  };
  if (input.name !== undefined) {
    if (input.name !== null && typeof input.name !== "string") {
      throw new Error("name must be a string.");
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    apply("name", name || undefined);
  }
  if (input.mode !== undefined) {
    if (!isPhoneLineMode(input.mode)) {
      throw new Error(`mode must be one of ${PHONE_LINE_MODES.join(", ")}.`);
    }
    apply("mode", input.mode);
  }
  if (input.numbers !== undefined) {
    apply("numbers", cleanNumbers(input.numbers, "numbers"));
  }
  if (input.operatorNumbers !== undefined) {
    apply("operatorNumbers", cleanNumbers(input.operatorNumbers, "operatorNumbers"));
  }
  if (input.control !== undefined) {
    const control = input.control === null ? undefined : normalizeControlRecipe(input.control);
    if (input.control !== null && !control) {
      throw new Error(
        `control must be { url, headers?, actions: { ${PHONE_LINE_CONTROL_ACTIONS.join(" | ")} } } with string headers.`,
      );
    }
    apply("control", control);
  }
  if (input.flushToken !== undefined) {
    apply("flushToken", cleanFlushToken(input.flushToken));
  }
  if (input.callerChats !== undefined) {
    apply("callerChats", cleanCallerChats(input.callerChats));
  }
  if (input.bindings !== undefined) {
    apply("bindings", cleanBindings(input.bindings, current.agentId));
  }
  if (changed.length === 0) {
    return { line: current, changed };
  }
  next.updatedAt = Date.now();
  if (!updatePhoneLineSettings(next)) {
    throw new Error(`No phone line "${input.lineId}" is registered.`);
  }
  log.info(`phone line ${input.lineId} updated (${changed.join(", ")}); key and webhook untouched`);
  return { line: next, changed };
}

/** Revoke the key, drop the webhook subscription and its callback, delete the row, remove the vault items. */
export async function removePhoneLine(lineId: string): Promise<{ removed: boolean; line?: PhoneLineRecord }> {
  const line = getPhoneLine(lineId);
  if (!line) {
    return { removed: false };
  }
  revokeApiKey(line.apiKeyId);
  unregisterSubscriptionsByOwnerTag(phoneLineOwnerTag(lineId));
  unregisterCallbacksWithPrefix(phoneLineWebhookCallbackId(lineId));
  deletePhoneLine(lineId);
  await deletePhoneLineSecrets({
    lineId,
    agentId: line.agentId,
    itemIds: [line.keyVaultItemId, line.webhookSecretVaultItemId].filter((id): id is string => Boolean(id)),
  });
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
  checks.push({
    check: "secrets in vault",
    ok: !needsReregistration(line),
    detail: needsReregistration(line)
      ? REREGISTER_MESSAGE
      : `line key item ${line.keyVaultItemId}, webhook secret item ${line.webhookSecretVaultItemId}; values never leave the vault`,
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
  // say-and-end is the exit's fallback when end is refused: worth naming, not worth failing the line.
  const missing = PHONE_LINE_CONTROL_ACTIONS.filter((action) => action !== "say-and-end" && !actions.includes(action));
  checks.push({
    check: "control recipe",
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? actions.includes("say-and-end")
          ? "say, add-message, end and say-and-end are all defined"
          : "say, add-message and end are all defined; no say-and-end, so a refused end has no terminator to fall back on"
        : line.control
          ? `missing action(s): ${missing.join(", ")}; live control of those is unavailable`
          : "no recipe stored; live control (say, add-message, end) is unavailable",
  });
  return { ok: checks.every((check) => check.ok), checks };
}
