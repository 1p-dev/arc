/**
 * Body-card choice lifting and card-update indexing for unified inbox entries.
 *
 * When an agent attaches `ui_show` cards to an entry's chat-message `body`
 * (`{ markdown?, uiIds? }`), any final choice action declared on those cards
 * is lifted into the entry's `options` with `optionFromCard[label] = { uiId, action }`.
 * The decision bar renders the choice and the card hides that action; a press
 * answers the entry (with stale-press `revision`) and records the card's
 * response in `ui_instances` so the agent sees both.
 *
 * `operator_request_cards(uiId, requestId)` indexes open entries referencing
 * each card so `ui_update` sets `updatedMark = 1` without re-sorting (`updatedAt`
 * unchanged) in O(log N) via `PRIMARY KEY (uiId, requestId)`.
 */

import type { DatabaseSync } from "node:sqlite";
import { INPUT_COMPONENT_NAMES, resolveBindingPath, VAULT_PATH_PATTERN } from "../../canon/a2ui-chat-catalogue.mjs";
import { isAllowedChoiceIcon, normaliseChoiceColour, type ChoiceColour } from "../../canon/lucide-icons.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import type { OperatorOptionMeta } from "./choices.js";
import type { InboxEntryBody, InboxOptionFromCard } from "./entry-fields.js";
import { extractInboxBodyUiIds } from "./entry-fields.js";

const MAX_LIFTED_OPTION_LENGTH = 60;
const MAX_TOTAL_OPTIONS = 10;

/**
 * Indexed lookup SQL used by `markOperatorEntriesUpdatedForCard`.
 * Exported so the `EXPLAIN QUERY PLAN` test verifies it uses `PRIMARY KEY (uiId, requestId)`.
 */
export const OPERATOR_REQUEST_CARDS_BY_UI_ID_SQL = "SELECT requestId FROM operator_request_cards WHERE uiId = ?";

/** Minimal read-only snapshot of a `ui_instances` card needed for lifting and revision capture. */
export type InboxBodyCardSnapshot = {
  uiId: string;
  sessionKey: string;
  state: string;
  round: number;
  revision: number;
  finalActions: readonly string[];
  spec: {
    components?: ReadonlyArray<Record<string, unknown>>;
  };
  data: Record<string, unknown>;
};

export type LiftedCardChoice = {
  label: string;
  fromCard: InboxOptionFromCard;
  icon?: string;
  colour?: ChoiceColour;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveTextProp(value: unknown, data: Record<string, unknown>): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (isPlainObject(value) && typeof value.path === "string" && value.path.startsWith("/")) {
    const resolved = resolveBindingPath(value.path, data, "");
    if (typeof resolved === "string" && resolved.trim()) {
      return resolved.trim();
    }
  }
  return undefined;
}

function extractActionName(actionProp: unknown): string | undefined {
  if (!isPlainObject(actionProp)) {
    return undefined;
  }
  const event = isPlainObject(actionProp.event) ? actionProp.event : actionProp;
  return typeof event.name === "string" && event.name.trim() ? event.name.trim() : undefined;
}

const INTERACTIVE_INPUT_COMPONENTS: ReadonlySet<string> = new Set<string>([...INPUT_COMPONENT_NAMES, "Segmented"]);

function hasVaultBindingProp(component: Record<string, unknown>): boolean {
  for (const value of Object.values(component)) {
    if (
      isPlainObject(value) &&
      typeof value.componentId !== "string" &&
      typeof value.path === "string" &&
      VAULT_PATH_PATTERN.test(value.path)
    ) {
      return true;
    }
  }
  return false;
}

function filePickerOffersFiles(component: Record<string, unknown>, data: Record<string, unknown>): boolean {
  const raw = component.options ?? component.items;
  const resolved =
    isPlainObject(raw) &&
    typeof raw.componentId !== "string" &&
    typeof raw.path === "string" &&
    raw.path.startsWith("/")
      ? resolveBindingPath(raw.path, data, "")
      : raw;
  return Array.isArray(resolved) && resolved.length > 0;
}

/**
 * Pure. Plain-word reason an open body card cannot be shown or answered inside
 * an Inbox entry, or null when the entry can display it (display-only cards,
 * plain Button choice cards with no inputs, and already-settled cards).
 */
export function unsupportedInboxBodyCardReason(card: InboxBodyCardSnapshot): string | null {
  if (card.state !== "open") {
    return null;
  }
  const components = Array.isArray(card.spec?.components) ? card.spec.components : [];
  const finalSet = new Set(
    (card.finalActions ?? []).map((a) => (typeof a === "string" ? a.trim() : "")).filter((a) => a.length > 0),
  );
  const hasFinalActions = finalSet.size > 0;
  let hasVault = false;
  let hasFormFlow = false;
  let hasInteractiveInput = false;
  let hasNonButtonFinalAction = false;
  let hasNotesButton = false;

  for (const comp of components) {
    if (!isPlainObject(comp)) {
      continue;
    }
    const kind = typeof comp.component === "string" ? comp.component : "";
    if (kind === "VaultField" || hasVaultBindingProp(comp)) {
      hasVault = true;
    }
    if (kind === "FormFlow") {
      hasFormFlow = true;
    }
    if (!hasFinalActions) {
      continue;
    }
    if (kind === "ChoicePicker" && comp.displayStyle === "files") {
      if (filePickerOffersFiles(comp, card.data)) {
        hasInteractiveInput = true;
      }
    } else if (kind === "SortableList") {
      if (comp.readOnly !== true) {
        hasInteractiveInput = true;
      }
    } else if (INTERACTIVE_INPUT_COMPONENTS.has(kind)) {
      hasInteractiveInput = true;
    } else if (kind === "ChoiceCards") {
      if (comp.readOnly !== true) {
        hasInteractiveInput = true;
      }
    } else if (kind === "CardStack") {
      if (
        comp.action !== undefined ||
        (comp.choose !== undefined && comp.choose !== false) ||
        comp.back !== undefined ||
        comp.value !== undefined
      ) {
        hasInteractiveInput = true;
      }
    }
    const actionName = extractActionName(comp.action);
    if (actionName && finalSet.has(actionName)) {
      if (kind !== "Button") {
        hasNonButtonFinalAction = true;
      } else if (typeof comp.notes === "string" && comp.notes.trim().length > 0) {
        hasNotesButton = true;
      }
    }
  }

  if (hasVault) {
    return `body.uiIds card "${card.uiId}" holds a form with a secret field, which an Inbox entry cannot show or submit. Show the card in your chat instead and link the operator there.`;
  }
  if (hasFormFlow) {
    return `body.uiIds card "${card.uiId}" holds a form, which an Inbox entry cannot show or submit. Show the card in your chat instead, or put plain choices in options.`;
  }
  if (hasInteractiveInput) {
    return `body.uiIds card "${card.uiId}" has interactive input fields that an Inbox entry cannot submit. Show the card in your chat instead, or put plain choices in options.`;
  }
  if (hasNonButtonFinalAction) {
    return `body.uiIds card "${card.uiId}" has interactive card choices that an Inbox entry cannot show or submit. Show the card in your chat instead, or put plain choices in options.`;
  }
  if (hasNotesButton) {
    return `body.uiIds card "${card.uiId}" has an action that requires notes, which an Inbox entry cannot submit. Show the card in your chat instead, or put plain choices in options.`;
  }
  return null;
}

/**
 * Pure. Extract liftable choice actions from one `ui_show` card's A2UI spec + data.
 * Only actions listed in `card.finalActions` are lifted; non-final UI controls
 * (tabs, disclosure, inspection toggles) stay inside the card. Cards carrying
 * forms or interactive inputs cannot be answered through lifted buttons and
 * return no lifted choices.
 */
export function extractLiftedChoicesFromCard(card: InboxBodyCardSnapshot): LiftedCardChoice[] {
  if (unsupportedInboxBodyCardReason(card) !== null) {
    return [];
  }
  const finalSet = new Set(
    (card.finalActions ?? []).map((a) => (typeof a === "string" ? a.trim() : "")).filter((a) => a.length > 0),
  );
  if (finalSet.size === 0) {
    return [];
  }
  const components = Array.isArray(card.spec?.components) ? card.spec.components : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const comp of components) {
    if (isPlainObject(comp) && typeof comp.id === "string" && comp.id) {
      byId.set(comp.id, comp);
    }
  }

  const labelByAction = new Map<string, string>();
  const metaByAction = new Map<string, OperatorOptionMeta>();
  const actionOrder: string[] = [];

  for (const comp of components) {
    if (!isPlainObject(comp)) {
      continue;
    }
    const actionName = extractActionName(comp.action);
    if (!actionName || !finalSet.has(actionName) || labelByAction.has(actionName)) {
      continue;
    }
    let label = resolveTextProp(comp.label, card.data);
    let rawIcon: string | undefined = typeof comp.icon === "string" ? comp.icon.trim().toLowerCase() : undefined;
    if (typeof comp.child === "string") {
      const child = byId.get(comp.child);
      if (child) {
        if (!label) {
          label = resolveTextProp(child.text ?? child.label, card.data);
        }
        if (!rawIcon && child.component === "Icon" && typeof child.name === "string") {
          rawIcon = child.name.trim().toLowerCase();
        }
        // Compiled Button shorthand places an Icon and Text inside a Row child.
        if (child.component === "Row" && Array.isArray(child.children)) {
          for (const nestedId of child.children) {
            if (typeof nestedId !== "string") {
              continue;
            }
            const nested = byId.get(nestedId);
            if (!nested) {
              continue;
            }
            if (!rawIcon && nested.component === "Icon" && typeof nested.name === "string") {
              rawIcon = nested.name.trim().toLowerCase();
            }
            if (!label && nested.component === "Text") {
              label = resolveTextProp(nested.text ?? nested.label, card.data);
            }
          }
        }
      }
    }
    const icon = rawIcon && isAllowedChoiceIcon(rawIcon) ? rawIcon : undefined;
    const toneCheck = comp.tone !== undefined ? normaliseChoiceColour(comp.tone) : {};
    const colour = toneCheck.warning ? undefined : toneCheck.colour;
    if (icon || colour) {
      metaByAction.set(actionName, {
        ...(icon ? { icon } : {}),
        ...(colour ? { colour } : {}),
      });
    }
    labelByAction.set(actionName, (label ?? actionName).slice(0, MAX_LIFTED_OPTION_LENGTH).trim());
    actionOrder.push(actionName);
  }

  // Include any declared final action that wasn't found on a top-level component.
  for (const actionName of finalSet) {
    if (!labelByAction.has(actionName)) {
      labelByAction.set(actionName, actionName.slice(0, MAX_LIFTED_OPTION_LENGTH).trim());
      actionOrder.push(actionName);
    }
  }

  const out: LiftedCardChoice[] = [];
  const seenLabels = new Set<string>();
  for (const action of actionOrder) {
    const label = labelByAction.get(action);
    if (!label) {
      continue;
    }
    const key = label.toLowerCase();
    if (seenLabels.has(key)) {
      continue;
    }
    seenLabels.add(key);
    const meta = metaByAction.get(action);
    out.push({
      label,
      fromCard: { uiId: card.uiId, action, cardRevision: card.revision },
      ...(meta?.icon ? { icon: meta.icon } : {}),
      ...(meta?.colour ? { colour: meta.colour } : {}),
    });
  }
  return out;
}

/**
 * Pure. Merge explicit entry options with lifted body-card choices, keeping
 * explicit option order first and attaching `fromCard` and lifted `icon`/`colour`
 * metadata by option label (explicit icon/colour takes precedence over lifted).
 */
export function mergeLiftedCardChoicesIntoOptions(params: {
  explicitOptions?: readonly string[];
  explicitOptionFromCard?: Record<string, InboxOptionFromCard>;
  explicitOptionMeta?: Record<string, OperatorOptionMeta>;
  liftedChoices: readonly LiftedCardChoice[];
}): {
  options?: string[];
  optionFromCard?: Record<string, InboxOptionFromCard>;
  optionMeta?: Record<string, OperatorOptionMeta>;
} {
  const out: string[] = [];
  const seenLower = new Map<string, string>();
  const fromCard: Record<string, InboxOptionFromCard> = { ...params.explicitOptionFromCard };
  const optionMeta: Record<string, OperatorOptionMeta> = {};
  if (params.explicitOptionMeta) {
    for (const [label, meta] of Object.entries(params.explicitOptionMeta)) {
      if (meta.icon || meta.colour) {
        optionMeta[label] = { ...meta };
      }
    }
  }

  for (const raw of params.explicitOptions ?? []) {
    const trimmed = raw.trim().slice(0, MAX_LIFTED_OPTION_LENGTH);
    const key = trimmed.toLowerCase();
    if (!trimmed || seenLower.has(key)) {
      continue;
    }
    seenLower.set(key, trimmed);
    out.push(trimmed);
    if (out.length >= MAX_TOTAL_OPTIONS) {
      break;
    }
  }

  for (const choice of params.liftedChoices) {
    const trimmed = choice.label.trim().slice(0, MAX_LIFTED_OPTION_LENGTH);
    const key = trimmed.toLowerCase();
    if (!trimmed) {
      continue;
    }
    const existingLabel = seenLower.get(key);
    if (existingLabel) {
      if (!fromCard[existingLabel]) {
        fromCard[existingLabel] = choice.fromCard;
      }
      if (choice.icon || choice.colour) {
        const current = optionMeta[existingLabel] ?? {};
        const merged: OperatorOptionMeta = {
          ...(choice.icon ? { icon: choice.icon } : {}),
          ...(choice.colour ? { colour: choice.colour } : {}),
          ...current,
        };
        if (merged.icon || merged.colour) {
          optionMeta[existingLabel] = merged;
        }
      }
      continue;
    }
    if (out.length >= MAX_TOTAL_OPTIONS) {
      break;
    }
    seenLower.set(key, trimmed);
    out.push(trimmed);
    fromCard[trimmed] = choice.fromCard;
    if (choice.icon || choice.colour) {
      optionMeta[trimmed] = {
        ...(choice.icon ? { icon: choice.icon } : {}),
        ...(choice.colour ? { colour: choice.colour } : {}),
      };
    }
  }

  const hasFromCard = Object.keys(fromCard).length > 0;
  // Ordinary options without lifted card choices keep the >= 2 minimum; lifted card
  // choices (e.g. a single confirm/pick-one final action) keep even a single option.
  if (out.length === 0 || (!hasFromCard && out.length < 2)) {
    return {};
  }
  // Keep optionMeta scoped to labels present in `out`.
  const keptLabels = new Set(out);
  const finalMeta: Record<string, OperatorOptionMeta> = {};
  for (const [label, meta] of Object.entries(optionMeta)) {
    if (keptLabels.has(label) && (meta.icon || meta.colour)) {
      finalMeta[label] = meta;
    }
  }
  return {
    options: out,
    ...(hasFromCard ? { optionFromCard: fromCard } : {}),
    ...(Object.keys(finalMeta).length > 0 ? { optionMeta: finalMeta } : {}),
  };
}

/**
 * Resolve every `uiId` in a chat-message body against the card store, verifying
 * each card exists and belongs to the asking chat (or reply target). Returns
 * the lifted choices and current card revisions for revision snapshotting.
 */
export function resolveAndLiftBodyCards(params: {
  body: InboxEntryBody | undefined;
  allowedSessionKeys: readonly string[];
  getCard?: (uiId: string) => InboxBodyCardSnapshot | null | undefined;
}):
  | {
      ok: true;
      uiIds: string[];
      liftedChoices: LiftedCardChoice[];
      cardRevisions: Record<string, number>;
    }
  | { ok: false; error: string; message: string } {
  const uiIds = extractInboxBodyUiIds(params.body);
  if (uiIds.length === 0) {
    return { ok: true, uiIds: [], liftedChoices: [], cardRevisions: {} };
  }
  if (!params.getCard) {
    return { ok: true, uiIds, liftedChoices: [], cardRevisions: {} };
  }
  const allowed = new Set(params.allowedSessionKeys.map((k) => k.trim().toLowerCase()).filter(Boolean));
  const liftedChoices: LiftedCardChoice[] = [];
  const cardRevisions: Record<string, number> = {};
  for (const uiId of uiIds) {
    const card = params.getCard(uiId);
    if (!card) {
      return {
        ok: false,
        error: "unknown_body_card",
        message: `body.uiIds references card "${uiId}", which does not exist.`,
      };
    }
    const cardSession = card.sessionKey.trim().toLowerCase();
    if (allowed.size > 0 && (!cardSession || !allowed.has(cardSession))) {
      return {
        ok: false,
        error: "body_card_wrong_session",
        message: `body.uiIds card "${uiId}" does not belong to this chat.`,
      };
    }
    const unsupportedReason = unsupportedInboxBodyCardReason(card);
    if (unsupportedReason) {
      return {
        ok: false,
        error: "body_card_form_not_supported",
        message: unsupportedReason,
      };
    }
    cardRevisions[uiId] = card.revision;
    if (card.state === "open") {
      liftedChoices.push(...extractLiftedChoicesFromCard(card));
    }
  }
  return { ok: true, uiIds, liftedChoices, cardRevisions };
}

/** Maintain `operator_request_cards` atomically inside an entry write or update. */
export function syncOperatorRequestCardIndex(
  db: DatabaseSync,
  requestId: string,
  body: InboxEntryBody | undefined,
): void {
  db.prepare("DELETE FROM operator_request_cards WHERE requestId = ?").run(...sqlParams(requestId));
  const uiIds = extractInboxBodyUiIds(body);
  if (uiIds.length === 0) {
    return;
  }
  const insert = db.prepare("INSERT OR IGNORE INTO operator_request_cards (uiId, requestId) VALUES (?, ?)");
  for (const uiId of uiIds) {
    insert.run(...sqlParams(uiId, requestId));
  }
}

/**
 * Called after `ui_update` modifies a card. Sets `updatedMark = 1` on any open
 * inbox entry referencing `uiId` WITHOUT bumping `updatedAt` (so the inbox list
 * does not re-sort when only a card changed).
 *
 * Returns the list of updated request ids (so callers/hooks can emit change events).
 */
export function markOperatorEntriesUpdatedForCard(uiId: string, onMarked?: (requestId: string) => void): string[] {
  const id = uiId.trim();
  if (!id) {
    return [];
  }
  try {
    const db = getOrchestrationDb();
    const rows = db.prepare(OPERATOR_REQUEST_CARDS_BY_UI_ID_SQL).all(...sqlParams(id)) as Array<{
      requestId: string;
    }>;
    if (rows.length === 0) {
      return [];
    }
    const updateStmt = db.prepare(
      `UPDATE operator_requests
       SET updatedMark = 1
       WHERE id = ?
         AND (status = 'pending' OR noticeUnread = 1)
         AND pendingDismissAt IS NULL`,
    );
    const marked: string[] = [];
    for (const row of rows) {
      const changes = Number(updateStmt.run(...sqlParams(row.requestId)).changes);
      if (changes > 0) {
        marked.push(row.requestId);
        onMarked?.(row.requestId);
      }
    }
    return marked;
  } catch {
    // Best-effort observer: never break ui_update if orchestration DB is unavailable in isolated unit tests.
    return [];
  }
}
