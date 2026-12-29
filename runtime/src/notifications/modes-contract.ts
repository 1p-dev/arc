/**
 * Contact notification modes contract (D3, D4, D10, A3-A5, A8, N-06).
 *
 * Pure, dependency-free types, ref-grammar validation, ref resolution,
 * warning evaluation, and starting-set / Current-mode builders. Zero database
 * or store imports so N-05, N-06, N-07, and N-09 can import cleanly.
 */

import { readOperatorRoutingForLevel, type NotificationLevel } from "./contract.js";

export const ALL_CHANNELS_REF = "*";
export const MODE_ROW_REF_PREFIX = "row:";
export const MODE_ROW_REF_MAX_LENGTH = 128;

const MODE_CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Reference to channels in a mode's level rule:
 * - "*"              - all channels currently on the contact's card, in card row order.
 * - "<channelId>"    - lowercase channel slug (/^[a-z0-9][a-z0-9_-]{0,63}$/); matches
 *                      every row for that channel on the contact's card in card order
 *                      (or the self-registered channel itself).
 * - "row:<rowId>"    - one specific contact_channels.id (or "self:<channelId>") row,
 *                      for picking a single target on a multi-target channel.
 */
export type ModeChannelRef = string;

export type ParsedModeChannelRef =
  | { readonly kind: "all" }
  | { readonly kind: "row"; readonly rowId: string }
  | { readonly kind: "channel"; readonly channelId: string };

export const NOTIFICATION_STRATEGIES = ["all-at-once", "best-one", "one-after-another"] as const;
export type NotificationStrategy = (typeof NOTIFICATION_STRATEGIES)[number];

/** Default wait between steps for "one-after-another" (10 minutes, A3). */
export const DEFAULT_ONE_AFTER_ANOTHER_WAIT_MS = 10 * 60_000;

/** Upper bound for custom `stepWaitMs` (24 hours) so misconfigured timers never overflow. */
export const MAX_ONE_AFTER_ANOTHER_WAIT_MS = 24 * 60 * 60_000;

export const BUILT_IN_MODE_IDS = ["current", "work", "home", "travelling", "away", "sleep"] as const;
export type BuiltInModeId = (typeof BUILT_IN_MODE_IDS)[number];

export type ModeLevelRule = {
  /** Ordered channel refs. Empty array means inbox only (no outbound channel alert). */
  readonly channels: readonly ModeChannelRef[];
  readonly strategy: NotificationStrategy;
  /** Optional wait in ms between steps when strategy === "one-after-another". Defaults to 600_000. */
  readonly stepWaitMs?: number;
  /**
   * Whether Urgent delivery to the phone may ring like a phone call (#618, D-1204).
   * Defaults to true when omitted; `false` sends a normal phone push without ringing (stock Sleep).
   */
  readonly ring?: boolean;
};

export type ModeRoutingTable = {
  readonly urgent: ModeLevelRule;
  readonly normal: ModeLevelRule;
  readonly low: ModeLevelRule;
};

export type ContactNotificationMode = {
  readonly id: string;
  readonly contactId: string;
  readonly name: string;
  readonly builtIn: boolean;
  readonly routing: ModeRoutingTable;
  /** Plain instructions for agents while this mode is in force (never changes the routing table, D3/D10). */
  readonly instructions: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ModeActor = {
  readonly kind: "operator" | "agent" | "system";
  readonly id?: string;
  readonly label?: string;
};

export type ActiveContactMode = {
  readonly contactId: string;
  /** Active named mode id, or null when a one-off override is active without saving a mode (N-09). */
  readonly modeId: string | null;
  readonly modeName: string;
  /** Present only for one-off overrides ("only email for the next hour", N-09). */
  readonly overrideRouting?: ModeRoutingTable;
  readonly overrideInstructions?: string;
  readonly setBy: ModeActor;
  readonly setAt: string;
  readonly endsAt?: string;
  readonly previousModeId?: string | null;
  readonly previousEndsAt?: string;
};

export type ModeWarning = {
  readonly code: "urgent_goes_nowhere";
  readonly message: string;
};

/** Metadata-only payload emitted on `contacts.modes.changed` (never instructions or message text). */
export type ContactModesChangedPayload = {
  readonly contactId: string;
  readonly activeModeId: string | null;
  readonly modeName: string;
  readonly setAt: string;
  readonly endsAt?: string;
};

/**
 * Minimal card row shape required to resolve mode channel refs and evaluate warnings.
 * Satisfied structurally by both `ContactChannelCardRow` (N-05) and `ContactChannel`.
 */
export type ModeResolvableCardRow = {
  readonly id: string;
  readonly channel: string;
  readonly capabilities?: {
    readonly availability?: { readonly ok: boolean };
  };
};

export type ResolvedModeStep<TRow extends ModeResolvableCardRow = ModeResolvableCardRow> = {
  readonly ref: ModeChannelRef;
  readonly channel: string;
  readonly rows: readonly TRow[];
};

export type StartingModeSpec = {
  readonly id: BuiltInModeId;
  readonly name: string;
  readonly builtIn: true;
  readonly routing: ModeRoutingTable;
  readonly instructions: string;
};

export type LegacyOperatorRouting = Readonly<Record<string, readonly string[] | undefined>>;

export type ModeValidationErrorCode = "invalid_mode_channel_ref" | "invalid_mode_strategy" | "invalid_mode_routing";

export type ModeRuleValidationResult =
  | { readonly ok: true; readonly rule: ModeLevelRule }
  | { readonly ok: false; readonly error: ModeValidationErrorCode; readonly message: string };

export type ModeRoutingValidationResult =
  | { readonly ok: true; readonly routing: ModeRoutingTable }
  | { readonly ok: false; readonly error: ModeValidationErrorCode; readonly message: string };

/** Default level rule for a contact with no modes (D10, A6): best one, in card row order. */
export const DEFAULT_CONTACT_LEVEL_RULE: ModeLevelRule = {
  channels: [ALL_CHANNELS_REF],
  strategy: "best-one",
};

export function isNotificationStrategy(raw: unknown): raw is NotificationStrategy {
  return typeof raw === "string" && (NOTIFICATION_STRATEGIES as readonly string[]).includes(raw);
}

/**
 * Validate and normalize one mode channel ref:
 * - "*" -> "*"
 * - "row:<rowId>" (case-sensitive prefix, non-empty id, no whitespace, max 128 chars) -> trimmed
 * - "<channelId>" -> lowercased slug matching /^[a-z0-9][a-z0-9_-]{0,63}$/
 * Returns null for any invalid input.
 */
export function normalizeModeChannelRef(raw: unknown): ModeChannelRef | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === ALL_CHANNELS_REF) {
    return ALL_CHANNELS_REF;
  }
  if (trimmed.startsWith(MODE_ROW_REF_PREFIX)) {
    const rowId = trimmed.slice(MODE_ROW_REF_PREFIX.length);
    if (!rowId || trimmed.length > MODE_ROW_REF_MAX_LENGTH || /\s/.test(rowId)) {
      return null;
    }
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (MODE_CHANNEL_ID_PATTERN.test(lower)) {
    return lower;
  }
  return null;
}

export function isValidModeChannelRef(raw: unknown): raw is ModeChannelRef {
  return normalizeModeChannelRef(raw) !== null;
}

export function parseModeChannelRef(raw: unknown): ParsedModeChannelRef | null {
  const normalized = normalizeModeChannelRef(raw);
  if (!normalized) {
    return null;
  }
  if (normalized === ALL_CHANNELS_REF) {
    return { kind: "all" };
  }
  if (normalized.startsWith(MODE_ROW_REF_PREFIX)) {
    return { kind: "row", rowId: normalized.slice(MODE_ROW_REF_PREFIX.length) };
  }
  return { kind: "channel", channelId: normalized };
}

export function validateModeLevelRule(raw: unknown, level?: NotificationLevel): ModeRuleValidationResult {
  const prefix = level ? `routing.${level}` : "routing rule";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_mode_routing", message: `${prefix} must be an object` };
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.channels)) {
    return {
      ok: false,
      error: "invalid_mode_routing",
      message: `${prefix}.channels must be an array`,
    };
  }
  const channels: ModeChannelRef[] = [];
  const seen = new Set<string>();
  for (const entry of record.channels) {
    const normalized = normalizeModeChannelRef(entry);
    if (!normalized) {
      return {
        ok: false,
        error: "invalid_mode_channel_ref",
        message: `${prefix}.channels contains invalid channel ref: ${String(entry)}`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      channels.push(normalized);
    }
  }
  if (!isNotificationStrategy(record.strategy)) {
    return {
      ok: false,
      error: "invalid_mode_strategy",
      message: `${prefix}.strategy must be one of ${NOTIFICATION_STRATEGIES.join(", ")}`,
    };
  }
  let stepWaitMs: number | undefined;
  if (record.stepWaitMs !== undefined) {
    if (
      typeof record.stepWaitMs !== "number" ||
      !Number.isFinite(record.stepWaitMs) ||
      !Number.isInteger(record.stepWaitMs) ||
      record.stepWaitMs <= 0 ||
      record.stepWaitMs > MAX_ONE_AFTER_ANOTHER_WAIT_MS
    ) {
      return {
        ok: false,
        error: "invalid_mode_routing",
        message: `${prefix}.stepWaitMs must be a positive integer up to ${MAX_ONE_AFTER_ANOTHER_WAIT_MS}`,
      };
    }
    stepWaitMs = record.stepWaitMs;
  }
  let ring: boolean | undefined;
  if (record.ring !== undefined) {
    if (typeof record.ring !== "boolean") {
      return {
        ok: false,
        error: "invalid_mode_routing",
        message: `${prefix}.ring must be a boolean`,
      };
    }
    ring = record.ring;
  }
  return {
    ok: true,
    rule: {
      channels,
      strategy: record.strategy,
      ...(stepWaitMs !== undefined ? { stepWaitMs } : {}),
      ...(ring !== undefined ? { ring } : {}),
    },
  };
}

export function validateModeRoutingTable(raw: unknown): ModeRoutingValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: "invalid_mode_routing",
      message: "routing must be an object with urgent, normal, and low rules",
    };
  }
  const record = raw as Record<string, unknown>;
  const urgent = validateModeLevelRule(record.urgent, "urgent");
  if (!urgent.ok) {
    return urgent;
  }
  const normal = validateModeLevelRule(record.normal, "normal");
  if (!normal.ok) {
    return normal;
  }
  const low = validateModeLevelRule(record.low, "low");
  if (!low.ok) {
    return low;
  }
  return {
    ok: true,
    routing: {
      urgent: urgent.rule,
      normal: normal.rule,
      low: low.rule,
    },
  };
}

/**
 * Resolve ordered mode channel refs against a contact's card rows into ordered delivery steps.
 *
 * - "*" expands into one step per distinct channel present in `cardRows` (in card row order),
 *   grouping that channel's rows together.
 * - "<channelId>" selects all rows for that channel in card row order.
 * - "row:<rowId>" selects the single matching row.
 * - Missing channels/rows are skipped cleanly (never an error).
 * - A row selected by an earlier ref is never included again.
 * - Pure & channel-agnostic: never branches on channel names.
 */
export function resolveModeChannelRefs<TRow extends ModeResolvableCardRow>(
  refs: readonly ModeChannelRef[],
  cardRows: readonly TRow[],
): ResolvedModeStep<TRow>[] {
  if (refs.length === 0 || cardRows.length === 0) {
    return [];
  }
  const steps: ResolvedModeStep<TRow>[] = [];
  const seenRowIds = new Set<string>();

  for (const rawRef of refs) {
    const parsed = parseModeChannelRef(rawRef);
    if (!parsed) {
      continue;
    }
    if (parsed.kind === "all") {
      const channelOrder: string[] = [];
      const rowsByChannel = new Map<string, TRow[]>();
      for (const row of cardRows) {
        if (seenRowIds.has(row.id)) {
          continue;
        }
        const channel = row.channel.trim().toLowerCase();
        if (!channel) {
          continue;
        }
        let bucket = rowsByChannel.get(channel);
        if (!bucket) {
          bucket = [];
          rowsByChannel.set(channel, bucket);
          channelOrder.push(channel);
        }
        bucket.push(row);
      }
      for (const channel of channelOrder) {
        const rows = rowsByChannel.get(channel) ?? [];
        if (rows.length === 0) {
          continue;
        }
        for (const row of rows) {
          seenRowIds.add(row.id);
        }
        steps.push({ ref: ALL_CHANNELS_REF, channel, rows });
      }
      continue;
    }

    if (parsed.kind === "channel") {
      const matched: TRow[] = [];
      for (const row of cardRows) {
        if (seenRowIds.has(row.id)) {
          continue;
        }
        if (row.channel.trim().toLowerCase() === parsed.channelId) {
          matched.push(row);
        }
      }
      if (matched.length > 0) {
        for (const row of matched) {
          seenRowIds.add(row.id);
        }
        steps.push({ ref: parsed.channelId, channel: parsed.channelId, rows: matched });
      }
      continue;
    }

    const row = cardRows.find((candidate) => candidate.id === parsed.rowId && !seenRowIds.has(candidate.id));
    if (row) {
      seenRowIds.add(row.id);
      steps.push({
        ref: `${MODE_ROW_REF_PREFIX}${parsed.rowId}`,
        channel: row.channel.trim().toLowerCase(),
        rows: [row],
      });
    }
  }

  return steps;
}

/**
 * Evaluate non-blocking mode warnings (A8).
 * Returns `urgent_goes_nowhere` when the Urgent rule resolves to zero reachable
 * channels on the contact's card (missing channels or channels whose declaration
 * reports `availability.ok === false`, such as disabled/unconfigured plugins).
 */
export function evaluateModeWarnings(
  routing: ModeRoutingTable,
  cardRows: readonly ModeResolvableCardRow[],
): ModeWarning[] {
  const steps = resolveModeChannelRefs(routing.urgent.channels, cardRows);
  const hasReachableRow = steps.some((step) => step.rows.some((row) => row.capabilities?.availability?.ok !== false));
  if (!hasReachableRow) {
    return [
      {
        code: "urgent_goes_nowhere",
        message:
          "Urgent notifications will not reach any available channel currently on this contact card (inbox only).",
      },
    ];
  }
  return [];
}

function appendUniqueChannelRefs(base: readonly string[], extras: readonly string[]): ModeChannelRef[] {
  const result: ModeChannelRef[] = [];
  const seen = new Set<string>();
  for (const raw of [...base, ...extras]) {
    const normalized = normalizeModeChannelRef(raw);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function pickOperatorRoutingList(
  routing: LegacyOperatorRouting | undefined,
  level: NotificationLevel,
): readonly string[] {
  if (!routing) {
    return [];
  }
  const explicit = readOperatorRoutingForLevel(routing, level);
  if (Array.isArray(explicit) && explicit.length > 0) {
    return explicit;
  }
  const fallback = routing.default;
  if (Array.isArray(fallback) && fallback.length > 0) {
    return fallback;
  }
  return [];
}

/**
 * Build the `Current` mode routing table from `operator.json` routing (Section 4.3).
 *
 * Reads canonical level keys (`urgent`, `normal`, `low`) first and falls back to
 * legacy aliases (`critical`, `normal`, `fyi`), then `default`, matching `#681`.
 * Preserves the operator's existing channel order first, then appends `"push"` (on `urgent`
 * and `normal` only — not `low`, unless `low` / legacy `fyi` explicitly named `"push"`)
 * and `"in-app"`.
 */
export function buildCurrentModeRouting(legacyRouting?: LegacyOperatorRouting): ModeRoutingTable {
  const urgentChannels = pickOperatorRoutingList(legacyRouting, "urgent");
  const normalChannels = pickOperatorRoutingList(legacyRouting, "normal");
  const lowChannels = pickOperatorRoutingList(legacyRouting, "low");
  return {
    urgent: {
      channels: appendUniqueChannelRefs(urgentChannels, ["push", "in-app"]),
      strategy: "all-at-once",
    },
    normal: {
      channels: appendUniqueChannelRefs(normalChannels, ["push", "in-app"]),
      strategy: "all-at-once",
    },
    low: {
      channels: appendUniqueChannelRefs(lowChannels, ["in-app"]),
      strategy: "all-at-once",
    },
  };
}

/**
 * Stock Away mode routing: awake but away from the computer.
 * Urgent reaches phone, Telegram, and the app; normal reaches phone and the app;
 * low stays in the app only.
 */
export const STOCK_AWAY_ROUTING: ModeRoutingTable = {
  urgent: { channels: ["push", "telegram", "in-app"], strategy: "all-at-once" },
  normal: { channels: ["push", "in-app"], strategy: "all-at-once" },
  low: { channels: ["in-app"], strategy: "all-at-once" },
};

/** Stock Sleep mode routing: Urgent pushes normally to phone + Telegram without ringing; Normal/Low stay quiet. */
export const STOCK_SLEEP_ROUTING: ModeRoutingTable = {
  urgent: { channels: ["push", "telegram"], strategy: "all-at-once", ring: false },
  normal: { channels: [], strategy: "all-at-once" },
  low: { channels: [], strategy: "all-at-once" },
};

/**
 * True only when `raw` matches the exact pre-T-1204 stock Sleep routing (before `ring: false` was added).
 * Used by the one-shot startup migration so untouched stock Sleep upgrades cleanly while operator edits stay intact.
 */
export function isPreRingStockSleepRouting(raw: unknown): boolean {
  const validated = validateModeRoutingTable(raw);
  if (!validated.ok) {
    return false;
  }
  const { urgent, normal, low } = validated.routing;
  return (
    urgent.strategy === "all-at-once" &&
    urgent.stepWaitMs === undefined &&
    urgent.ring === undefined &&
    urgent.channels.length === 2 &&
    urgent.channels[0] === "push" &&
    urgent.channels[1] === "telegram" &&
    normal.strategy === "all-at-once" &&
    normal.stepWaitMs === undefined &&
    normal.ring === undefined &&
    normal.channels.length === 0 &&
    low.strategy === "all-at-once" &&
    low.stepWaitMs === undefined &&
    low.ring === undefined &&
    low.channels.length === 0
  );
}

/**
 * The six starting modes seeded on the primary operator contact (A5).
 * `Current` is seeded from pre-Round-2 `operator.json` routing so nothing changes on day one.
 */
export function buildStartingModesSeed(legacyRouting?: LegacyOperatorRouting): readonly StartingModeSpec[] {
  return [
    {
      id: "current",
      name: "Current",
      builtIn: true,
      routing: buildCurrentModeRouting(legacyRouting),
      instructions: "",
    },
    {
      id: "work",
      name: "Work",
      builtIn: true,
      routing: {
        urgent: { channels: [ALL_CHANNELS_REF], strategy: "all-at-once" },
        normal: {
          channels: ["in-app", "push", "telegram"],
          strategy: "one-after-another",
          stepWaitMs: DEFAULT_ONE_AFTER_ANOTHER_WAIT_MS,
        },
        low: { channels: [], strategy: "all-at-once" },
      },
      instructions: "",
    },
    {
      id: "home",
      name: "Home",
      builtIn: true,
      routing: {
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
        normal: { channels: ["push"], strategy: "best-one" },
        low: { channels: [], strategy: "all-at-once" },
      },
      instructions: "",
    },
    {
      id: "travelling",
      name: "Travelling",
      builtIn: true,
      routing: {
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
        normal: { channels: ["push"], strategy: "best-one" },
        low: { channels: [], strategy: "all-at-once" },
      },
      instructions: "",
    },
    {
      id: "away",
      name: "Away",
      builtIn: true,
      routing: STOCK_AWAY_ROUTING,
      instructions: "",
    },
    {
      id: "sleep",
      name: "Sleep",
      builtIn: true,
      routing: STOCK_SLEEP_ROUTING,
      instructions: "",
    },
  ];
}
