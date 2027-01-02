/**
 * Notification channel contract (D11, N-01).
 *
 * A small, dependency-free contract every notification channel implements —
 * messaging plugins through one shared adapter (N-02), the web UI bell (N-03),
 * and Sidekick phone push (N-04) — declaring seven things so routing, agent
 * tools, and settings pages never branch on channel names.
 */

export const NOTIFICATION_LEVELS = ["urgent", "normal", "low"] as const;
export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

/** Legacy priority spellings accepted for two releases (A10). */
export const LEGACY_NOTIFICATION_LEVEL_ALIASES = ["critical", "quiet", "fyi"] as const;
export type LegacyNotificationLevelAlias = (typeof LEGACY_NOTIFICATION_LEVEL_ALIASES)[number];

/** Canonical levels plus legacy aliases accepted at write boundaries for two releases (A10). */
export const ACCEPTED_NOTIFICATION_LEVELS = [...NOTIFICATION_LEVELS, ...LEGACY_NOTIFICATION_LEVEL_ALIASES] as const;
export type AcceptedNotificationLevel = (typeof ACCEPTED_NOTIFICATION_LEVELS)[number];

const ACCEPTED_LEVEL_SET: ReadonlySet<string> = new Set(ACCEPTED_NOTIFICATION_LEVELS);

export const NOTIFICATION_KINDS = ["question", "approval", "notice", "info", "reply", "test"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** The Inbox page, where an inbox entry opens at `/inbox/<id>`. */
export const INBOX_ENTRY_WEB_ROUTE = "/inbox";

/** True when `kind` represents a durable inbox entry (as opposed to ephemeral `reply` or `test`). */
export function isInboxEntryNotificationKind(kind: NotificationKind): boolean {
  return kind === "question" || kind === "approval" || kind === "notice" || kind === "info";
}

/** Build the web path that opens an inbox entry on the Inbox page (`/inbox/<itemId>`). */
export function inboxEntryWebPath(itemId: string): string {
  return `${INBOX_ENTRY_WEB_ROUTE}/${encodeURIComponent(itemId.trim())}`;
}

/** True when `raw` names a canonical notification level or a supported legacy alias. */
export function isAcceptedNotificationLevel(raw: unknown): raw is AcceptedNotificationLevel {
  return typeof raw === "string" && ACCEPTED_LEVEL_SET.has(raw.trim().toLowerCase());
}

/**
 * Normalize current and legacy priority words ("critical", "urgent", "normal",
 * "quiet", "fyi", "low") onto the three-level vocabulary (D9, A10).
 */
export function normalizeNotificationLevel(raw: string | undefined): NotificationLevel {
  switch (raw?.trim().toLowerCase()) {
    case "urgent":
    case "critical":
      return "urgent";
    case "low":
    case "fyi":
      return "low";
    case "normal":
    case "quiet":
    default:
      return "normal";
  }
}

/** Maximum character length for a one-line Urgent reason (D7, N-08). */
export const MAX_URGENT_REASON_LENGTH = 200;

export const URGENT_REASON_REQUIRED_CODE = "urgent_reason_required" as const;
export const URGENT_REASON_TOO_LONG_CODE = "urgent_reason_too_long" as const;

export const URGENT_REASON_REQUIRED_MESSAGE =
  'Urgent notifications require a one-line `reason` explaining why this needs the person now (it is shown to them). Pass `reason: "..."` (up to 200 characters) and try again, or use `urgency: "normal"` if it can wait.';

export const URGENT_REASON_TOO_LONG_MESSAGE = `The \`reason\` must be one short line of at most ${MAX_URGENT_REASON_LENGTH} characters (it is shown to the person). Shorten \`reason\` and try again.`;

export type UrgentReasonValidationResult =
  | { readonly ok: true; readonly reason?: string }
  | {
      readonly ok: false;
      readonly error: typeof URGENT_REASON_REQUIRED_CODE | typeof URGENT_REASON_TOO_LONG_CODE;
      readonly message: string;
    };

/** Collapse escaped/literal line breaks, tabs and runs of whitespace into a single trimmed line. */
export function normalizeUrgentReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw
    .replace(/\\r\\n|\\n|\\r|\\t/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized || undefined;
}

/**
 * Validate a notification's one-line `reason` against its normalized level (D7, N-08).
 * Required when `level === "urgent"`; bounded to `MAX_URGENT_REASON_LENGTH` whenever given.
 */
export function validateUrgentReason(level: NotificationLevel, raw: unknown): UrgentReasonValidationResult {
  const reason = normalizeUrgentReason(raw);
  if (reason && reason.length > MAX_URGENT_REASON_LENGTH) {
    return {
      ok: false,
      error: URGENT_REASON_TOO_LONG_CODE,
      message: URGENT_REASON_TOO_LONG_MESSAGE,
    };
  }
  if (level !== "urgent") {
    return { ok: true };
  }
  if (!reason) {
    return {
      ok: false,
      error: URGENT_REASON_REQUIRED_CODE,
      message: URGENT_REASON_REQUIRED_MESSAGE,
    };
  }
  return { ok: true, reason };
}

/**
 * Prefix a full-payload channel message body with the Urgent reason line when present.
 * Pointer/preview channels (such as phone push) keep `text` clean and carry `reason` separately.
 */
export function formatTextWithUrgentReason(text: string, level: NotificationLevel, reason?: string): string {
  const line = level === "urgent" ? normalizeUrgentReason(reason) : undefined;
  if (!line) {
    return text;
  }
  return `Urgent: ${line}\n\n${text}`;
}

/**
 * Read one level's routing list from an `operator.json` routing map.
 * Accepts canonical keys (`urgent`, `normal`, `low`) and falls back to legacy
 * aliases (`critical` for `urgent`, `fyi` for `low`) only when the canonical
 * key is absent (`undefined`).
 */
export function readOperatorRoutingForLevel(
  routing: Readonly<Record<string, readonly string[] | undefined>> | undefined,
  level: NotificationLevel,
): readonly string[] | undefined {
  if (!routing) {
    return undefined;
  }
  const canonical = routing[level];
  if (canonical !== undefined) {
    return canonical;
  }
  if (level === "urgent") {
    return routing.critical;
  }
  if (level === "low") {
    return routing.fyi;
  }
  return undefined;
}

function canonicalRoutingKey(key: string): string {
  switch (key) {
    case "critical":
      return "urgent";
    case "fyi":
      return "low";
    default:
      return key;
  }
}

/**
 * Return a routing map with at most one canonical key per level (`urgent`,
 * `normal`, `low`, plus `default` or other non-legacy keys). Legacy `critical`
 * and `fyi` keys are migrated onto `urgent` / `low` when the canonical key is
 * absent and always cleared from the output.
 */
export function canonicalizeOperatorRouting(
  routing: Readonly<Record<string, unknown>> | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!routing) {
    return out;
  }
  // Apply legacy keys first so canonical keys always win if both are present.
  for (const [key, value] of Object.entries(routing)) {
    if (!Array.isArray(value)) {
      continue;
    }
    if (key === "critical" || key === "fyi") {
      out[canonicalRoutingKey(key)] = value.map(String);
    }
  }
  for (const [key, value] of Object.entries(routing)) {
    if (!Array.isArray(value)) {
      continue;
    }
    if (key !== "critical" && key !== "fyi") {
      out[key] = value.map(String);
    }
  }
  return out;
}

/**
 * Merge a routing patch onto an existing routing table, writing only canonical
 * level keys (`urgent`, `normal`, `low`) and clearing legacy `critical`/`fyi`
 * keys so no level ever has two competing keys.
 */
export function mergeOperatorRouting(
  existing: Readonly<Record<string, unknown>> | undefined,
  incoming: Readonly<Record<string, unknown>> | undefined,
): Record<string, string[]> {
  const merged = canonicalizeOperatorRouting(existing);
  if (!incoming) {
    return merged;
  }
  const normalizedIncoming = canonicalizeOperatorRouting(incoming);
  for (const [key, value] of Object.entries(normalizedIncoming)) {
    merged[key] = value;
  }
  return merged;
}

export type NotificationTarget = Record<string, string>;

export type NotificationAddressField = {
  /** Key stored on the target / contact channel row (e.g. "chat_id", "user_id", "address", "to"). */
  readonly key: string;
  /** Human label for UI forms and agent schemas. */
  readonly label: string;
  readonly placeholder?: string;
  readonly optional?: boolean;
};

/** 1. How the channel is addressed. */
export type NotificationAddressing =
  | {
      readonly kind: "configured";
      /** Address fields to collect; the first non-optional field is the primary address. */
      readonly fields: readonly NotificationAddressField[];
      /** Whether a person may configure multiple targets on this channel. */
      readonly multiple: boolean;
    }
  | {
      readonly kind: "self-registered";
      /** What registers itself ("device" for Sidekick phones, "browser" for web UI). */
      readonly unit: "device" | "browser";
    };

/** 2. What text the channel may carry. */
export type NotificationPayloadPolicy = {
  /**
   * - "full": carries item text, context, and Urgent reason line.
   * - "pointer-only": pointer / fixed line only; never message text.
   * - "pointer-or-preview": pointer by default; short plain-text preview only when both recipient device and instance opt in.
   */
  readonly content: "full" | "pointer-only" | "pointer-or-preview";
  /** True when the channel renders markdown natively (otherwise markdown is stripped before delivery). */
  readonly markdown: boolean;
};

export type NotificationAnswerMode =
  /** Answer in the Arc / Sidekick inbox UI (`operator.respondToRequest`). */
  | "open-item"
  /** Interactive buttons on the notification/message itself. */
  | "buttons"
  /** Provider-native quote/thread reply correlated by messageId. */
  | "native-reply"
  /** Plain follow-up message in the conversation (sole-pending correlation). */
  | "text-reply";

/** 3. How a person answers on this channel. */
export type NotificationAnswering = {
  /** Supported ways to answer. Empty means one-way only. */
  readonly modes: readonly NotificationAnswerMode[];
  /** Upper bound on inline choice buttons, when bounded (e.g. 3 for phone banners). */
  readonly maxOptionButtons?: number;
  /** How button presses arrive when `modes` includes "buttons". */
  readonly buttonDispatch?: "interactive-handler" | "inbound-message" | "gateway-rpc";
};

/** 5. Whether a tap can open the item, the source chat, or a fresh chat from a notice. */
export type NotificationNavigation = {
  readonly openItem: boolean;
  readonly openChat: boolean;
  readonly openFreshChat: boolean;
};

/** 7. Whether the channel can deliver right now. */
export type NotificationAvailability = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type NotificationDeliveryCheckContext = {
  readonly recipientId?: string;
  readonly target?: NotificationTarget;
  readonly accountId?: string;
  /**
   * Optional per-request memo map shared across channel `declare` and
   * `canDeliverNow` calls in one list/route pass so providers read config and
   * runtime snapshots once per request instead of once per channel.
   */
  readonly snapshotCache?: Map<symbol, unknown>;
};

/** Declarations 1-6 plus display metadata owned by the channel. */
export type NotificationChannelCapabilities = {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  /**
   * True for internal or test-only channels (`mcp`, `dev-fake-channel`) that
   * stay deliverable via `getNotificationChannel` but are omitted from default
   * user-facing channel lists and UI pickers.
   */
  readonly hidden?: boolean;
  readonly addressing: NotificationAddressing;
  readonly payload: NotificationPayloadPolicy;
  readonly answering: NotificationAnswering;
  /** 4. Whether a sent notification can be updated in place (e.g. settled / buttons removed). */
  readonly canUpdate: boolean;
  readonly navigation: NotificationNavigation;
  /** 6. Whether the channel supports sending a test notification. */
  readonly testable: boolean;
};

/** Complete declaration returned by the reader (declarations 1-6 plus live 7). */
export type NotificationChannelDeclaration = NotificationChannelCapabilities & {
  readonly availability: NotificationAvailability;
};

export type NotificationAction =
  | {
      kind: "open_chat";
      agentId?: string;
      prompt: string;
      label?: string;
      projectId?: string;
      hidden?: boolean;
    }
  | {
      kind: "site_assist";
      prompt: string;
      label?: string;
    }
  | {
      kind: "open_path";
      path: string;
      label?: string;
    }
  | {
      kind: "restore_settings";
      label?: string;
    };

export type NotificationDeliveryInput = {
  /** Inbox item id (same value as `requestId`). Absent for non-inbox `reply` or `test`. */
  readonly itemId?: string;
  readonly kind: NotificationKind;
  readonly level: NotificationLevel;
  /** Fixed system tags (`source:*`, `kind:*`, `recipient:*`, `channel:*`, `project:*`) plus validated free-form tags. */
  readonly tags: readonly string[];
  /** One-line reason why this item is Urgent (required at Urgent in Round 2; optional in Round 1). */
  readonly reason?: string;
  /** Plain-words sender label (agent name, flow/harness label, or product name). */
  readonly senderName: string;
  /** Stable agent id when the item comes from an agent (safe for privacy-gated channel titles). */
  readonly senderAgentId?: string;
  /** Primary text (question, notice, or reply prose). Channels with pointer payloads gate or omit this. */
  readonly text: string;
  /** Optional subject line for channels that carry one (e.g. email). */
  readonly subject?: string;
  readonly context?: string;
  /** Source chat session key, when raised from a chat. */
  readonly chatId?: string;
  readonly expectReply: boolean;
  /** Answer choices as offered on the item (see `recommendation` for any separate recommended choice). */
  readonly options?: readonly string[];
  /** Optional per-option icon and colour metadata keyed by choice label (used by channels like Telegram). */
  readonly optionMeta?: Readonly<Record<string, { readonly icon?: string; readonly colour?: string }>>;
  readonly recommendation?: string;
  readonly explainable?: boolean;
  readonly action?: NotificationAction;
  readonly deadline?: string;
  readonly timeoutMs?: number;
  /** Configured target(s) for `addressing.kind === "configured"` channels. */
  readonly targets?: readonly NotificationTarget[];
  readonly idempotencyKey?: string;
  /**
   * Set by the router (`router.ts`) only, and only when the recipient is the
   * primary operator and the mode in force on their card chose this channel:
   * never for an explicit channel list, a test, or the fallback. A channel
   * that does something stronger for such an item (the phone rings for an
   * Urgent one, `phone.ts`) reads it; callers cannot set it.
   */
  readonly routedByOperatorMode?: true;
};

export type NotificationDeliveryRecord = {
  readonly targetLabel?: string;
  readonly accountId?: string;
  readonly conversationId?: string;
  readonly messageId?: string;
  readonly sessionKey?: string;
};

export type NotificationTargetFailure = {
  readonly target: string;
  readonly error: string;
};

export type NotificationDeliveryResult =
  | {
      readonly ok: true;
      readonly deliveries?: readonly NotificationDeliveryRecord[];
      readonly failedTargets?: readonly NotificationTargetFailure[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly failedTargets?: readonly NotificationTargetFailure[];
      /**
       * The channel could not take this item and says it is not a failure to report: the route goes on to the next
       * channel and `failedChannels` has no entry for it. A test or a strict route still reports `error`.
       */
      readonly notForThisChannel?: boolean;
    };

export type NotificationUpdateInput = {
  readonly itemId: string;
  readonly outcome: "answered" | "expired" | "cancelled" | "updated";
  readonly text: string;
  readonly delivery: NotificationDeliveryRecord;
};

export interface NotificationChannel {
  /** Stable lowercase channel id ("in-app", "push", "telegram", "email", ...). */
  readonly id: string;
  /**
   * Declarations 1-6. A method rather than a frozen object so channels backed by
   * live config (e.g. plugin button/edit support per account) stay accurate
   * without re-registering.
   */
  declare(context?: NotificationDeliveryCheckContext): NotificationChannelCapabilities;
  /** Declaration 7: synchronous readiness check so routing and UI reads never stall on I/O. */
  canDeliverNow(context?: NotificationDeliveryCheckContext): NotificationAvailability;
  /** Deliver an inbox item, reply alert, or test notification. */
  deliver(input: NotificationDeliveryInput): Promise<NotificationDeliveryResult>;
  /** Optional: update/settle a previously delivered message in place (when `canUpdate` is true). */
  update?(input: NotificationUpdateInput): Promise<boolean>;
  /**
   * Optional: channel-specific test send. When omitted on a testable channel,
   * callers deliver a standard `kind: "test"` input via `deliver()`.
   */
  sendTest?(context?: NotificationDeliveryCheckContext): Promise<NotificationDeliveryResult>;
  /**
   * Optional: resolve a configured target object into the channel's canonical
   * outbound/inbound address string (e.g. Discord `user_id` -> `user:<id>`).
   */
  resolveTargetAddress?(target: NotificationTarget): string | undefined;
  /**
   * Optional: normalize an address string for case/format-insensitive matching
   * across target checks and delivery/reply correlation (e.g. lowercasing email).
   */
  normalizeAddress?(address: string): string;
}
