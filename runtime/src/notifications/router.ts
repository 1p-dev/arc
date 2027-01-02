/**
 * Unified notification router (D1, D4, D5, D10, D11, A3, A6, N-07).
 *
 * One place decides every delivery: given an item, its normalized level, and
 * its recipient contact id, it reads the contact's card rows and active mode
 * (defaulting to `{ channels: ["*"], strategy: "best-one" }` for contacts with
 * no modes), snapshots registered channel declarations and live availability
 * ONCE per route call, expands mode channel refs with `resolveModeChannelRefs`,
 * and dispatches using one of the three built-in strategies:
 *
 * - `all-at-once`: delivers concurrently to every available resolved step
 *   (first answer on any channel settles all copies).
 * - `best-one`: walks resolved steps in order, delivers to the first available
 *   step, and fails over immediately to the next available step on send error.
 * - `one-after-another`: delivers starting at `startStepIndex` (default 0),
 *   skipping unavailable steps and failing over immediately on send error; when
 *   the item expects a reply and further steps remain, returns `nextStepIndex`
 *   and `nextStepWaitMs` so the caller persists the step index and schedules
 *   the next step on `deadline-timer.ts`.
 *
 * Zero hardcoded channel names (D11): only imports the web UI channel id
 * constant for D5's fail-open fallback when config or mode lookup throws.
 */

import {
  getContact,
  getPrimaryContact,
  listContactCardChannelRows,
  MAIN_LIST_ID,
} from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { contactRowToNotificationTarget, isOperatorVouchedCardRow, type ContactChannelCardRow } from "./card-rows.js";
import {
  normalizeNotificationLevel,
  type NotificationChannel,
  type NotificationChannelDeclaration,
  type NotificationDeliveryCheckContext,
  type NotificationDeliveryInput,
  type NotificationDeliveryRecord,
  type NotificationDeliveryResult,
  type NotificationLevel,
  type NotificationTarget,
  type NotificationTargetFailure,
} from "./contract.js";
import {
  normalizeNotificationAddress,
  readChannelDeclaration,
  resolveNotificationTargetAddress,
} from "./declarations.js";
import { defaultNotificationTargetAddress } from "./formatting.js";
import {
  DEFAULT_CONTACT_LEVEL_RULE,
  DEFAULT_ONE_AFTER_ANOTHER_WAIT_MS,
  normalizeModeChannelRef,
  parseModeChannelRef,
  resolveModeChannelRefs,
  type ActiveContactMode,
  type ModeChannelRef,
  type ModeLevelRule,
} from "./modes-contract.js";
import { getActiveContactMode, getContactMode } from "./modes-store.js";
import { listNotificationChannels, normalizeNotificationChannelId } from "./registry.js";
import { WEB_UI_NOTIFICATION_CHANNEL_ID } from "./web-ui.js";

const log = createSubsystemLogger("notifications-router");

export type NotificationRouteItem = Omit<
  NotificationDeliveryInput,
  "targets" | "level" | "idempotencyKey" | "routedByOperatorMode"
> & {
  readonly idempotencyKey?: string;
};

export type NotificationRouteStep = {
  readonly index: number;
  readonly ref: ModeChannelRef;
  readonly channelId: string;
  readonly rows: readonly ContactChannelCardRow[];
  readonly targets: readonly NotificationTarget[];
  readonly declaration: NotificationChannelDeclaration | null;
  readonly channel: NotificationChannel | null;
  readonly available: boolean;
  readonly unavailableReason?: string;
};

export type PlannedNotificationRoute = {
  readonly contactId: string;
  readonly level: NotificationLevel;
  readonly activeMode: ActiveContactMode | null;
  readonly rule: ModeLevelRule;
  readonly steps: readonly NotificationRouteStep[];
  readonly fallbackUsed: boolean;
  readonly fallbackError?: string;
  /**
   * True only when the recipient is the primary operator and the steps come
   * from the mode in force on their card: not an explicit channel list or a
   * test (`ruleOverride`), not the fallback, not a contact with no mode.
   * Channels read it as `routedByOperatorMode` (the phone rings on it).
   */
  readonly viaOperatorMode?: boolean;
};

export type PlanNotificationRouteParams = {
  /** Recipient contact id or handle. Defaults to the primary operator contact when omitted. */
  readonly recipientContactId?: string;
  /** Canonical level or legacy alias (`critical` / `urgent`, `normal` / `quiet`, `fyi` / `low`). */
  readonly level?: string;
  /** Optional pre-loaded card rows (for unit tests or synthetic config seams). */
  readonly cardRows?: readonly ContactChannelCardRow[];
  /** Optional explicit level rule override (e.g. `operator.testChannel`, `notifyOpenChat`). */
  readonly ruleOverride?: ModeLevelRule;
  /** Optional active mode override (bypasses DB mode read when provided). */
  readonly activeModeOverride?: ActiveContactMode | null;
  /** Optional clock override in ms since epoch. */
  readonly now?: number;
};

export type RouteFallbackSenderParams = {
  readonly channelId: string;
  readonly targets: readonly NotificationTarget[];
  readonly step: NotificationRouteStep;
  readonly input: NotificationDeliveryInput;
};

export type RouteChannelDeliveredParams = {
  readonly channelId: string;
  readonly step: NotificationRouteStep;
  readonly targets: readonly NotificationTarget[];
  readonly result: NotificationDeliveryResult;
};

export type ExcludedNotificationTarget = {
  readonly channel: string;
  readonly accountId?: string | null;
  readonly address?: string | null;
  readonly rowId?: string | null;
};

export type RouteNotificationOptions = {
  /** Optional pre-loaded card rows (for unit tests or synthetic config seams). */
  readonly cardRows?: readonly ContactChannelCardRow[];
  /** Optional explicit level rule override (e.g. `operator.testChannel`, `notifyOpenChat`). */
  readonly ruleOverride?: ModeLevelRule;
  /** Optional active mode override. */
  readonly activeModeOverride?: ActiveContactMode | null;
  /** Starting step index for `one-after-another` resumption (default 0). */
  readonly startStepIndex?: number;
  /** Clock override in ms since epoch. */
  readonly now?: number;
  /**
   * When true (used by `operator.testChannel`), unavailable or missing channels
   * are reported as explicit failures rather than skipped silently.
   */
  readonly strictAvailability?: boolean;
  /**
   * When true (used when a caller explicitly names `channels: [...]`), any
   * named channel or `row:<id>` that resolves to no configured/vouched target
   * is reported as `no_target_configured` in `failedChannels` rather than
   * returning empty `notified` + empty `failed` (P3-1).
   */
  readonly reportMissingExplicit?: boolean;
  /**
   * Optional channel ids already delivered for this item without per-target
   * delivery records (e.g. self-registered `in-app`/`push`, used by escalation
   * sweeps so a mode switch from `one-after-another` to `all-at-once` never
   * sends a second alert to an already-notified channel like `in-app`, P3-2).
   */
  readonly excludeChannels?: readonly string[];
  /**
   * Optional per-target deliveries already sent for this item (sourced from
   * `operator_request_deliveries`). Excludes only the already-delivered rows/targets
   * rather than whole channel ids so a later step on the same channel with a
   * different row (e.g. `["row:<email 1>", "telegram", "row:<email 2>"]`) still delivers.
   */
  readonly excludeTargets?: readonly ExcludedNotificationTarget[];
  /**
   * Optional fallback sender used only when a channel is not registered in the
   * notification channel registry (legacy test seams).
   */
  readonly fallbackSender?: (params: RouteFallbackSenderParams) => Promise<NotificationDeliveryResult>;
  /** Optional hook invoked after a channel step delivers successfully. */
  readonly onChannelDelivered?: (params: RouteChannelDeliveredParams) => Promise<void> | void;
};

export type RouteNotificationResult = {
  readonly plan: PlannedNotificationRoute;
  readonly notifiedChannels: string[];
  readonly failedChannels: Array<{ channel: string; error: string }>;
  readonly deliveries: Array<{ channelId: string; record: NotificationDeliveryRecord }>;
  readonly attemptedStepIndexes: number[];
  readonly deliveredStepIndex: number | null;
  readonly nextStepIndex: number | null;
  readonly nextStepWaitMs: number | null;
};

type ChannelSnapshotEntry = {
  readonly channel: NotificationChannel;
  readonly declaration: NotificationChannelDeclaration;
};

type ChannelSnapshot = {
  readonly byId: ReadonlyMap<string, ChannelSnapshotEntry>;
  readonly declarations: readonly NotificationChannelDeclaration[];
};

/**
 * Read every registered channel's declaration and live availability ONCE for a
 * single route evaluation, preventing per-row `getRuntimeSnapshot()` walks
 * (#674 P3-5).
 */
function snapshotRegisteredChannels(): ChannelSnapshot {
  const byId = new Map<string, ChannelSnapshotEntry>();
  const declarations: NotificationChannelDeclaration[] = [];
  const checkContext: NotificationDeliveryCheckContext = { snapshotCache: new Map<symbol, unknown>() };
  for (const channel of listNotificationChannels()) {
    const id = normalizeNotificationChannelId(channel.id);
    if (!id || byId.has(id)) {
      continue;
    }
    const declaration = readChannelDeclaration(channel, checkContext);
    if (!declaration) {
      continue;
    }
    byId.set(id, { channel, declaration });
    declarations.push(declaration);
  }
  return { byId, declarations };
}

function formatFailedTargetLabel(channelId: string, target: string): string {
  const trimmed = target.trim();
  if (!trimmed || trimmed === channelId) {
    return channelId;
  }
  if (trimmed.startsWith(`${channelId}[`)) {
    return trimmed;
  }
  return `${channelId}[${trimmed}]`;
}

function resolveRecipientIdentity(recipientContactId?: string): {
  readonly contactId: string;
  readonly isPrimaryOperator: boolean;
} {
  const trimmed = typeof recipientContactId === "string" ? recipientContactId.trim() : "";
  const primaryOperator = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (!trimmed) {
    const card = primaryOperator ?? ensureOperatorCard();
    return { contactId: card.id, isPrimaryOperator: true };
  }
  if (primaryOperator && (primaryOperator.id === trimmed || primaryOperator.handle === trimmed)) {
    return { contactId: primaryOperator.id, isPrimaryOperator: true };
  }
  const contact = getContact(trimmed);
  if (contact) {
    return {
      contactId: contact.id,
      isPrimaryOperator: primaryOperator?.id === contact.id,
    };
  }
  return { contactId: trimmed, isPrimaryOperator: false };
}

function resolveModeRuleForLevel(
  contactId: string,
  level: NotificationLevel,
  nowMs: number,
  activeModeOverride?: ActiveContactMode | null,
): {
  readonly activeMode: ActiveContactMode | null;
  readonly rule: ModeLevelRule;
} {
  const activeMode = activeModeOverride !== undefined ? activeModeOverride : getActiveContactMode(contactId, nowMs);
  if (!activeMode) {
    return { activeMode: null, rule: DEFAULT_CONTACT_LEVEL_RULE };
  }
  if (activeMode.overrideRouting) {
    return { activeMode, rule: activeMode.overrideRouting[level] };
  }
  if (activeMode.modeId) {
    const found = getContactMode(contactId, activeMode.modeId, { now: nowMs });
    if (found.mode) {
      return { activeMode: found.active ?? activeMode, rule: found.mode.routing[level] };
    }
  }
  return { activeMode, rule: DEFAULT_CONTACT_LEVEL_RULE };
}

function buildSteps(
  refs: readonly ModeChannelRef[],
  cardRows: readonly ContactChannelCardRow[],
  snapshot: ChannelSnapshot,
  includeMissingExplicit = false,
): NotificationRouteStep[] {
  const resolvedSteps = resolveModeChannelRefs(refs, cardRows);
  const steps: NotificationRouteStep[] = resolvedSteps.map((step, index) => {
    const channelId = normalizeNotificationChannelId(step.channel);
    const entry = snapshot.byId.get(channelId);
    const declaration = entry?.declaration ?? null;
    const channel = entry?.channel ?? null;
    const targets: NotificationTarget[] = [];
    for (const row of step.rows) {
      if (!row.selfRegistered) {
        targets.push(contactRowToNotificationTarget(row, declaration));
      }
    }

    let available = true;
    let unavailableReason: string | undefined;
    if (!channel || !declaration) {
      available = false;
      unavailableReason = "channel_not_registered";
    } else if (!declaration.availability.ok) {
      available = false;
      unavailableReason = declaration.availability.reason || "unavailable";
    } else if (declaration.addressing.kind === "configured" && targets.length === 0) {
      available = false;
      unavailableReason = "no_target_configured";
    }

    return {
      index,
      ref: step.ref,
      channelId,
      rows: step.rows,
      targets,
      declaration,
      channel,
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  });

  if (includeMissingExplicit) {
    const presentChannels = new Set(steps.map((step) => step.channelId));
    const presentRefs = new Set(steps.map((step) => normalizeModeChannelRef(step.ref) ?? step.ref));
    for (const rawRef of refs) {
      const normalizedRef = normalizeModeChannelRef(rawRef);
      const parsed = parseModeChannelRef(rawRef);
      if (!parsed || !normalizedRef) {
        continue;
      }
      if (parsed.kind === "row") {
        if (presentRefs.has(normalizedRef)) {
          continue;
        }
        presentRefs.add(normalizedRef);
        steps.push({
          index: steps.length,
          ref: normalizedRef,
          channelId: normalizedRef,
          rows: [],
          targets: [],
          declaration: null,
          channel: null,
          available: false,
          unavailableReason: "no_target_configured",
        });
        continue;
      }
      if (parsed.kind !== "channel" || presentChannels.has(parsed.channelId)) {
        continue;
      }
      presentChannels.add(parsed.channelId);
      const entry = snapshot.byId.get(parsed.channelId);
      const declaration = entry?.declaration ?? null;
      const channel = entry?.channel ?? null;
      const unavailableReason =
        !channel || !declaration
          ? "channel_not_registered"
          : declaration.addressing.kind === "configured"
            ? "no_target_configured"
            : declaration.availability.ok
              ? undefined
              : declaration.availability.reason || "unavailable";
      steps.push({
        index: steps.length,
        ref: parsed.channelId,
        channelId: parsed.channelId,
        rows: [],
        targets: [],
        declaration,
        channel,
        available: unavailableReason === undefined,
        ...(unavailableReason ? { unavailableReason } : {}),
      });
    }
  }

  return steps;
}

function ensureFallbackWebUiRow(
  contactId: string,
  cardRows: readonly ContactChannelCardRow[],
  snapshot: ChannelSnapshot,
): ContactChannelCardRow[] {
  if (cardRows.some((row) => normalizeNotificationChannelId(row.channel) === WEB_UI_NOTIFICATION_CHANNEL_ID)) {
    return [...cardRows];
  }
  const webUiDecl = snapshot.byId.get(WEB_UI_NOTIFICATION_CHANNEL_ID)?.declaration;
  return [
    ...cardRows,
    {
      id: `self:${WEB_UI_NOTIFICATION_CHANNEL_ID}`,
      contactId,
      channel: WEB_UI_NOTIFICATION_CHANNEL_ID,
      account: null,
      address: "self-registered",
      label: null,
      position: cardRows.length,
      selfRegistered: true,
      verified: true,
      ...(webUiDecl ? { capabilities: webUiDecl } : {}),
    },
  ];
}

/**
 * Plan a notification route without performing any outbound sends.
 * Reads channel declarations and availability ONCE per call.
 */
export function planNotificationRoute(params: PlanNotificationRouteParams): PlannedNotificationRoute {
  const level = normalizeNotificationLevel(params.level);
  const nowMs = params.now ?? Date.now();
  const snapshot = snapshotRegisteredChannels();
  const { contactId, isPrimaryOperator } = resolveRecipientIdentity(params.recipientContactId);

  const loadCardRows = (): ContactChannelCardRow[] => {
    const rawRows = params.cardRows
      ? [...params.cardRows]
      : listContactCardChannelRows(contactId, { declarations: snapshot.declarations });
    // Operator trust boundary (#680 P1-1): on the primary operator card, only
    // self-registered channels and operator-vouched rows (`verified && verifiedBy === "operator"`)
    // participate in operator routing. Non-operator contacts use all their rows in order.
    return isPrimaryOperator && !params.cardRows ? rawRows.filter(isOperatorVouchedCardRow) : rawRows;
  };

  let cardRows: ContactChannelCardRow[];
  try {
    cardRows = loadCardRows();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error("failed to read contact card channel rows; falling back to web UI channel only", {
      evt: "notification-route-card-read-failed",
      contactId,
      level,
      error: message,
    });
    const fallbackRule: ModeLevelRule = {
      channels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
      strategy: "all-at-once",
    };
    const fallbackRows = ensureFallbackWebUiRow(contactId, [], snapshot);
    return {
      contactId,
      level,
      activeMode: null,
      rule: fallbackRule,
      steps: buildSteps(fallbackRule.channels, fallbackRows, snapshot),
      fallbackUsed: true,
      fallbackError: message,
    };
  }

  if (params.ruleOverride) {
    return {
      contactId,
      level,
      activeMode: params.activeModeOverride ?? null,
      rule: params.ruleOverride,
      steps: buildSteps(params.ruleOverride.channels, cardRows, snapshot, true),
      fallbackUsed: false,
    };
  }

  try {
    const { activeMode, rule } = resolveModeRuleForLevel(contactId, level, nowMs, params.activeModeOverride);
    return {
      contactId,
      level,
      activeMode,
      rule,
      steps: buildSteps(rule.channels, cardRows, snapshot),
      fallbackUsed: false,
      ...(isPrimaryOperator && activeMode !== null ? { viaOperatorMode: true } : {}),
    };
  } catch (error) {
    // D5: mode or legacy operator.json lookup failure must never block inbox
    // recording or freeze empty modes — log loudly and fall back to web UI.
    const message = error instanceof Error ? error.message : String(error);
    log.error("failed to resolve notification mode; falling back to web UI channel only", {
      evt: "notification-route-mode-lookup-failed",
      contactId,
      level,
      error: message,
    });
    const fallbackRule: ModeLevelRule = {
      channels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
      strategy: "all-at-once",
    };
    const fallbackRows = ensureFallbackWebUiRow(contactId, cardRows, snapshot);
    return {
      contactId,
      level,
      activeMode: null,
      rule: fallbackRule,
      steps: buildSteps(fallbackRule.channels, fallbackRows, snapshot),
      fallbackUsed: true,
      fallbackError: message,
    };
  }
}

type StepDispatchOutcome = {
  readonly ok: boolean;
  readonly channelId: string;
  readonly deliveries: Array<{ channelId: string; record: NotificationDeliveryRecord }>;
  readonly failedChannels: Array<{ channel: string; error: string }>;
};

function withCanonicalChannelTag(tags: readonly string[], channelId: string): readonly string[] {
  const channelTag = `channel:${channelId}`;
  if (tags.includes(channelTag)) {
    return tags;
  }
  const insertAt = tags.findIndex(
    (tag) =>
      !tag.startsWith("source:") &&
      !tag.startsWith("kind:") &&
      !tag.startsWith("recipient:") &&
      !tag.startsWith("channel:"),
  );
  if (insertAt === -1) {
    return [...tags, channelTag];
  }
  return [...tags.slice(0, insertAt), channelTag, ...tags.slice(insertAt)];
}

async function dispatchStepSendTest(
  step: NotificationRouteStep,
  recipientContactId: string,
): Promise<NotificationDeliveryResult> {
  const channel = step.channel;
  if (!channel?.sendTest) {
    return { ok: false, error: step.unavailableReason ?? "channel_not_registered" };
  }
  if (step.targets.length === 0) {
    return await channel.sendTest({ recipientId: recipientContactId });
  }
  if (step.targets.length === 1) {
    const target = step.targets[0];
    const accountId = target.account?.trim() || target.accountId?.trim() || undefined;
    return await channel.sendTest({
      recipientId: recipientContactId,
      target,
      ...(accountId ? { accountId } : {}),
    });
  }
  const deliveries: NotificationDeliveryRecord[] = [];
  const failedTargets: NotificationTargetFailure[] = [];
  for (let i = 0; i < step.targets.length; i += 1) {
    const target = step.targets[i];
    const targetLabel = target.label?.trim() || `#${i}`;
    const accountId = target.account?.trim() || target.accountId?.trim() || undefined;
    try {
      const outcome = await channel.sendTest({
        recipientId: recipientContactId,
        target,
        ...(accountId ? { accountId } : {}),
      });
      if (outcome.ok) {
        if (outcome.deliveries?.length) {
          deliveries.push(...outcome.deliveries);
        }
        if (outcome.failedTargets?.length) {
          failedTargets.push(...outcome.failedTargets);
        }
      } else if (outcome.failedTargets?.length) {
        failedTargets.push(...outcome.failedTargets);
      } else {
        failedTargets.push({ target: targetLabel, error: outcome.error || "send_failed" });
      }
    } catch (error) {
      failedTargets.push({
        target: targetLabel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (deliveries.length > 0 || failedTargets.length < step.targets.length) {
    return {
      ok: true,
      ...(deliveries.length > 0 ? { deliveries } : {}),
      ...(failedTargets.length > 0 ? { failedTargets } : {}),
    };
  }
  return {
    ok: false,
    error: failedTargets[0]?.error ?? "send_failed",
    ...(failedTargets.length > 0 ? { failedTargets } : {}),
  };
}

async function dispatchStep(
  step: NotificationRouteStep,
  item: NotificationRouteItem,
  plan: PlannedNotificationRoute,
  options?: RouteNotificationOptions,
): Promise<StepDispatchOutcome> {
  const level = plan.level;
  const recipientContactId = plan.contactId;
  const tags = withCanonicalChannelTag(item.tags, step.channelId);
  // Only the plan says whether the operator's mode chose this: a caller's own field is dropped.
  const {
    routedByOperatorMode: _callerClaim,
    ...itemFields
  }: NotificationRouteItem & { routedByOperatorMode?: unknown } = item;
  const idempotencyScope = step.ref !== step.channelId ? step.ref : step.channelId;
  const deliveryInput: NotificationDeliveryInput = {
    ...itemFields,
    tags,
    level,
    ...(plan.viaOperatorMode === true && plan.rule.ring !== false ? { routedByOperatorMode: true } : {}),
    ...(step.targets.length > 0 ? { targets: step.targets } : {}),
    idempotencyKey: item.idempotencyKey ?? (item.itemId ? `op_${item.itemId}_${idempotencyScope}` : undefined),
  };

  let result: NotificationDeliveryResult;
  try {
    if (step.channel) {
      result =
        item.kind === "test" && step.channel.sendTest
          ? await dispatchStepSendTest(step, recipientContactId)
          : await step.channel.deliver(deliveryInput);
    } else if (options?.fallbackSender) {
      result = await options.fallbackSender({
        channelId: step.channelId,
        targets: step.targets,
        step,
        input: deliveryInput,
      });
    } else {
      return {
        ok: false,
        channelId: step.channelId,
        deliveries: [],
        failedChannels: [{ channel: step.channelId, error: step.unavailableReason ?? "channel_not_registered" }],
      };
    }
  } catch (error) {
    return {
      ok: false,
      channelId: step.channelId,
      deliveries: [],
      failedChannels: [{ channel: step.channelId, error: error instanceof Error ? error.message : String(error) }],
    };
  }

  const failedTargets = result.failedTargets ?? [];
  const rawDeliveries = result.ok ? (result.deliveries ?? []) : [];
  const allTargetsFailed =
    failedTargets.length > 0 &&
    rawDeliveries.length === 0 &&
    (step.targets.length === 0 || failedTargets.length >= step.targets.length);

  if (result.ok && !allTargetsFailed) {
    if (options?.onChannelDelivered) {
      try {
        await options.onChannelDelivered({
          channelId: step.channelId,
          step,
          targets: step.targets,
          result,
        });
      } catch (error) {
        return {
          ok: true,
          channelId: step.channelId,
          deliveries: rawDeliveries.map((record) => ({ channelId: step.channelId, record })),
          failedChannels: [
            ...failedTargets.map((failure) => ({
              channel: formatFailedTargetLabel(step.channelId, failure.target),
              error: failure.error,
            })),
            {
              channel: `${step.channelId}[onOutbound]`,
              error: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    }
    return {
      ok: true,
      channelId: step.channelId,
      deliveries: rawDeliveries.map((record) => ({ channelId: step.channelId, record })),
      failedChannels: failedTargets.map((failure) => ({
        channel: formatFailedTargetLabel(step.channelId, failure.target),
        error: failure.error,
      })),
    };
  }

  if (!result.ok && result.notForThisChannel === true && item.kind !== "test" && options?.strictAvailability !== true) {
    return { ok: false, channelId: step.channelId, deliveries: [], failedChannels: [] };
  }

  if (failedTargets.length > 0) {
    return {
      ok: false,
      channelId: step.channelId,
      deliveries: [],
      failedChannels: failedTargets.map((failure) => ({
        channel: formatFailedTargetLabel(step.channelId, failure.target),
        error: failure.error,
      })),
    };
  }

  return {
    ok: false,
    channelId: step.channelId,
    deliveries: [],
    failedChannels: [
      {
        channel: step.channelId,
        error: (!result.ok ? result.error : undefined) || "send_failed",
      },
    ],
  };
}

function canAttemptStep(step: NotificationRouteStep, options?: RouteNotificationOptions): boolean {
  if (step.available) {
    return true;
  }
  // Legacy test seams inject a fallback sender without registering messaging plugins.
  // Only attempt unregistered channels that actually carry targets (or standalone in-app),
  // so missing self-registered channels like unregistered `push` are skipped without error.
  if (!step.channel && options?.fallbackSender) {
    if (step.channelId === WEB_UI_NOTIFICATION_CHANNEL_ID || step.targets.length > 0) {
      return true;
    }
  }
  return false;
}

function targetMatchesExcluded(
  channelId: string,
  row: ContactChannelCardRow,
  target: NotificationTarget,
  excluded: ExcludedNotificationTarget,
): boolean {
  const excludedRowId = excluded.rowId?.trim();
  if (excludedRowId && excludedRowId === row.id) {
    return true;
  }
  const excludedAddr = excluded.address?.trim();
  if (!excludedAddr) {
    return false;
  }
  const normExcludedAddr = normalizeNotificationAddress(channelId, excludedAddr);
  if (!normExcludedAddr) {
    return false;
  }
  const resolvedRowAddr =
    resolveNotificationTargetAddress(channelId, target) ?? defaultNotificationTargetAddress(target) ?? row.address;
  const normResolvedRowAddr = normalizeNotificationAddress(channelId, resolvedRowAddr);
  const normRawRowAddr = normalizeNotificationAddress(channelId, row.address);
  if (normExcludedAddr !== normResolvedRowAddr && normExcludedAddr !== normRawRowAddr) {
    return false;
  }
  const excludedAcc = excluded.accountId?.trim().toLowerCase() ?? "";
  const rowAcc = (row.account ?? target.account ?? target.accountId ?? "").trim().toLowerCase();
  if (excludedAcc && rowAcc && excludedAcc !== rowAcc) {
    return false;
  }
  return true;
}

function applyStepExclusions(
  step: NotificationRouteStep,
  excludedChannels: ReadonlySet<string> | null,
  excludedTargets: readonly ExcludedNotificationTarget[] | null,
): NotificationRouteStep | null {
  if (excludedChannels?.has(step.channelId)) {
    return null;
  }
  if (!excludedTargets || excludedTargets.length === 0 || step.targets.length === 0) {
    return step;
  }
  const matchingForChannel = excludedTargets.filter(
    (entry) => normalizeNotificationChannelId(entry.channel) === step.channelId,
  );
  if (matchingForChannel.length === 0) {
    return step;
  }
  const keptRows: ContactChannelCardRow[] = [];
  const keptTargets: NotificationTarget[] = [];
  let targetIndex = 0;
  for (const row of step.rows) {
    if (row.selfRegistered) {
      keptRows.push(row);
      continue;
    }
    const target = step.targets[targetIndex++];
    if (!target) {
      continue;
    }
    if (matchingForChannel.some((excluded) => targetMatchesExcluded(step.channelId, row, target, excluded))) {
      continue;
    }
    keptRows.push(row);
    keptTargets.push(target);
  }
  if (keptTargets.length === 0) {
    return null;
  }
  if (keptTargets.length === step.targets.length) {
    return step;
  }
  return {
    ...step,
    rows: keptRows,
    targets: keptTargets,
  };
}

/**
 * Route and deliver one notification item for `(item, level, recipientContactId)`
 * according to the recipient contact's card rows and active mode.
 */
export async function routeNotification(
  item: NotificationRouteItem,
  level: string | undefined,
  recipientContactId?: string,
  options?: RouteNotificationOptions,
): Promise<RouteNotificationResult> {
  const plan = planNotificationRoute({
    recipientContactId,
    level,
    cardRows: options?.cardRows,
    ruleOverride: options?.ruleOverride,
    activeModeOverride: options?.activeModeOverride,
    now: options?.now,
  });

  const notifiedChannels: string[] = [];
  const failedChannels: Array<{ channel: string; error: string }> = [];
  const deliveries: Array<{ channelId: string; record: NotificationDeliveryRecord }> = [];
  const attemptedStepIndexes: number[] = [];

  if (plan.steps.length === 0) {
    return {
      plan,
      notifiedChannels,
      failedChannels,
      deliveries,
      attemptedStepIndexes,
      deliveredStepIndex: null,
      nextStepIndex: null,
      nextStepWaitMs: null,
    };
  }

  const excludedChannels = options?.excludeChannels
    ? new Set(options.excludeChannels.map((ch) => normalizeNotificationChannelId(ch)).filter(Boolean))
    : null;
  const excludedTargets = options?.excludeTargets && options.excludeTargets.length > 0 ? options.excludeTargets : null;

  if (plan.rule.strategy === "all-at-once") {
    const strict = options?.strictAvailability === true;
    const reportMissing = options?.reportMissingExplicit === true;
    const stepsToDispatch: NotificationRouteStep[] = [];
    for (const rawStep of plan.steps) {
      const step = applyStepExclusions(rawStep, excludedChannels, excludedTargets);
      if (!step) {
        continue;
      }
      if (canAttemptStep(step, options)) {
        stepsToDispatch.push(step);
      } else if (strict) {
        const error =
          !step.channel && options?.fallbackSender && step.targets.length === 0
            ? "no_target_configured"
            : (step.unavailableReason ?? "channel_not_registered");
        failedChannels.push({
          channel: step.channelId,
          error,
        });
      } else if (
        reportMissing &&
        (step.unavailableReason === "no_target_configured" || (!step.channel && step.targets.length === 0))
      ) {
        failedChannels.push({
          channel: step.channelId,
          error: "no_target_configured",
        });
      }
    }

    const outcomes = await Promise.all(
      stepsToDispatch.map(async (step) => {
        attemptedStepIndexes.push(step.index);
        return await dispatchStep(step, item, plan, options);
      }),
    );

    let deliveredStepIndex: number | null = null;
    for (let i = 0; i < outcomes.length; i += 1) {
      const outcome = outcomes[i];
      if (outcome.ok) {
        if (!notifiedChannels.includes(outcome.channelId)) {
          notifiedChannels.push(outcome.channelId);
        }
        if (deliveredStepIndex === null) {
          deliveredStepIndex = stepsToDispatch[i].index;
        }
        deliveries.push(...outcome.deliveries);
      }
      failedChannels.push(...outcome.failedChannels);
    }

    return {
      plan,
      notifiedChannels,
      failedChannels,
      deliveries,
      attemptedStepIndexes,
      deliveredStepIndex,
      nextStepIndex: null,
      nextStepWaitMs: null,
    };
  }

  if (plan.rule.strategy === "best-one") {
    let deliveredStepIndex: number | null = null;
    for (const rawStep of plan.steps) {
      const step = applyStepExclusions(rawStep, excludedChannels, excludedTargets);
      if (!step || !canAttemptStep(step, options)) {
        continue;
      }
      attemptedStepIndexes.push(step.index);
      const outcome = await dispatchStep(step, item, plan, options);
      if (outcome.ok) {
        notifiedChannels.push(outcome.channelId);
        deliveries.push(...outcome.deliveries);
        failedChannels.push(...outcome.failedChannels);
        deliveredStepIndex = step.index;
        break;
      }
      failedChannels.push(...outcome.failedChannels);
    }
    return {
      plan,
      notifiedChannels,
      failedChannels,
      deliveries,
      attemptedStepIndexes,
      deliveredStepIndex,
      nextStepIndex: null,
      nextStepWaitMs: null,
    };
  }

  // Strategy: `one-after-another` (A3).
  const startIdx = Math.max(0, Math.floor(options?.startStepIndex ?? 0));
  let deliveredStepIndex: number | null = null;
  for (let i = startIdx; i < plan.steps.length; i += 1) {
    const step = applyStepExclusions(plan.steps[i], excludedChannels, excludedTargets);
    if (!step || !canAttemptStep(step, options)) {
      continue;
    }
    attemptedStepIndexes.push(step.index);
    const outcome = await dispatchStep(step, item, plan, options);
    if (outcome.ok) {
      notifiedChannels.push(outcome.channelId);
      deliveries.push(...outcome.deliveries);
      failedChannels.push(...outcome.failedChannels);
      deliveredStepIndex = step.index;
      break;
    }
    failedChannels.push(...outcome.failedChannels);
  }

  const nextStepIndex =
    item.expectReply && deliveredStepIndex !== null && deliveredStepIndex + 1 < plan.steps.length
      ? deliveredStepIndex + 1
      : null;
  const nextStepWaitMs = nextStepIndex !== null ? (plan.rule.stepWaitMs ?? DEFAULT_ONE_AFTER_ANOTHER_WAIT_MS) : null;

  return {
    plan,
    notifiedChannels,
    failedChannels,
    deliveries,
    attemptedStepIndexes,
    deliveredStepIndex,
    nextStepIndex,
    nextStepWaitMs,
  };
}

/**
 * Resolve the ordered physical contact channel rows selected by the router for
 * a contact at a given level (used by flow `targetResolver` to replace legacy
 * per-row `urgencies`/`priority` selection; D10, A6, #680 P2-3).
 *
 * Skips self-registered rows (which have no physical conversation address) and
 * skips registered channels whose live availability reports `ok: false`.
 */
export function resolveContactRouteRows(params: {
  readonly contactId: string;
  readonly level?: string;
  readonly now?: number;
}): {
  readonly plan: PlannedNotificationRoute;
  readonly rows: readonly ContactChannelCardRow[];
} {
  const plan = planNotificationRoute({
    recipientContactId: params.contactId,
    level: params.level,
    now: params.now,
  });
  const rows: ContactChannelCardRow[] = [];
  for (const step of plan.steps) {
    // If the channel is registered in the notification registry and reports
    // unavailable (disabled/unconfigured plugin), skip it cleanly (P3-6).
    if (step.declaration && !step.declaration.availability.ok) {
      continue;
    }
    for (const row of step.rows) {
      if (row.selfRegistered) {
        continue;
      }
      rows.push(row);
    }
  }
  return { plan, rows };
}
