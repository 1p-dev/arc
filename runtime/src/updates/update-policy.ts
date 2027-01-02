/**
 * Pure resolution of update policy and first-notice snooze state.
 *
 * Binding invariants:
 * - Self-hosted installations update model lists automatically by default
 *   (unless locked off by env), while Arc versions and notices wait until the
 *   owner explicitly saves a choice (including "Turn both off").
 * - Closing the first Home notice with `×` is NOT a "no": it hides the notice
 *   for 7 days and brings it back ONCE a week later. A second `×` hides it on
 *   Home while keeping `needsChoice: true` so Admin > Installation > Runtime >
 *   Updates still shows "Not chosen yet".
 * - Hosted installations keep platform-managed Arc upgrades (`arcMode: "platform"`)
 *   and automatic model list updates (unless locked off by env), and never ask
 *   the self-hosted choice prompt.
 * - `update.arc === "auto"` degrades safely to `"notify"` whenever the Phase 2
 *   host updater helper is not installed.
 */

import { isVitestRun } from "../canon/test-gateway-mode.js";
import { MODEL_CATALOGUE_REFRESH_ENV } from "../catalog/catalogue-refresh.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";

export type UpdateChoiceMode = "auto" | "notify" | "off";
export type ArcEffectiveMode = "platform" | "auto" | "notify" | "off";

/** How long the first `×` dismissal hides the Home choice notice before returning once. */
export const CHOICE_PROMPT_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

const OFF_VALUES = new Set(["0", "false", "off", "no"]);
const ON_VALUES = new Set(["1", "true", "on", "yes"]);

export interface ChoicePromptSnoozeState {
  choicePromptDismissedCount: number;
  choicePromptHiddenUntil: string | null;
}

export interface ResolveUpdatePolicyInput {
  cfg: PlayerOneConfig | undefined;
  env?: NodeJS.ProcessEnv;
  isHosted: boolean;
  helperInstalled?: boolean;
  snooze?: ChoicePromptSnoozeState;
  nowMs?: number;
  /** Allows tests to exercise polling without setting the env toggle. */
  allowInVitest?: boolean;
}

export interface ResolvedUpdatePolicy {
  isHosted: boolean;
  needsChoice: boolean;
  showChoiceNotice: boolean;
  configuredArc: UpdateChoiceMode | null;
  configuredModels: UpdateChoiceMode | null;
  choiceSetAt: string | null;
  arcMode: ArcEffectiveMode;
  modelsMode: UpdateChoiceMode;
  modelsLockedByEnv: boolean;
  helperInstalled: boolean;
  pollingEnabled: boolean;
}

function normalizeChoiceMode(value: unknown): UpdateChoiceMode | null {
  if (value === "auto" || value === "notify" || value === "off") {
    return value;
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isModelsRefreshLockedOffByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[MODEL_CATALOGUE_REFRESH_ENV]?.trim().toLowerCase();
  return raw !== undefined && OFF_VALUES.has(raw);
}

function isPollingBlockedByVitest(env: NodeJS.ProcessEnv, allowInVitest: boolean): boolean {
  if (allowInVitest) {
    return false;
  }
  if (!isVitestRun(env)) {
    return false;
  }
  const raw = env[MODEL_CATALOGUE_REFRESH_ENV]?.trim().toLowerCase();
  return !(raw !== undefined && ON_VALUES.has(raw));
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) {
    return null;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveShowChoiceNotice(
  needsChoice: boolean,
  snooze: ChoicePromptSnoozeState | undefined,
  nowMs: number,
): boolean {
  if (!needsChoice) {
    return false;
  }
  const dismissedCount = Math.max(0, Math.trunc(snooze?.choicePromptDismissedCount ?? 0));
  if (dismissedCount === 0) {
    return true;
  }
  if (dismissedCount === 1) {
    const hiddenUntilMs = parseTimestampMs(snooze?.choicePromptHiddenUntil);
    if (hiddenUntilMs === null) {
      return true;
    }
    return nowMs >= hiddenUntilMs;
  }
  // Dismissed a second time after its one-week return: stays hidden on Home,
  // while `needsChoice` remains true.
  return false;
}

/**
 * Pure state transition when the owner clicks `×` on the first-choice Home notice.
 * Never mutates `1p.json` and never turns checks off for good.
 */
export function applyChoicePromptDismissal(current: ChoicePromptSnoozeState, nowMs: number): ChoicePromptSnoozeState {
  const count = Math.max(0, Math.trunc(current.choicePromptDismissedCount));
  if (count === 0) {
    return {
      choicePromptDismissedCount: 1,
      choicePromptHiddenUntil: new Date(nowMs + CHOICE_PROMPT_SNOOZE_MS).toISOString(),
    };
  }
  if (count === 1) {
    const hiddenUntilMs = parseTimestampMs(current.choicePromptHiddenUntil);
    // Guard against duplicate clicks across open tabs before the 7-day snooze
    // expires: keep the pending one-week return intact until the notice has
    // actually come back.
    if (hiddenUntilMs !== null && nowMs < hiddenUntilMs) {
      return {
        choicePromptDismissedCount: 1,
        choicePromptHiddenUntil: current.choicePromptHiddenUntil,
      };
    }
    return {
      choicePromptDismissedCount: 2,
      choicePromptHiddenUntil: null,
    };
  }
  return {
    choicePromptDismissedCount: count,
    choicePromptHiddenUntil: null,
  };
}

export function resolveUpdatePolicy(input: ResolveUpdatePolicyInput): ResolvedUpdatePolicy {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const helperInstalled = input.helperInstalled === true;
  const modelsLockedByEnv = isModelsRefreshLockedOffByEnv(env);
  const vitestBlocked = isPollingBlockedByVitest(env, input.allowInVitest === true);
  const configuredArc = normalizeChoiceMode(input.cfg?.update?.arc);
  const configuredModels = normalizeChoiceMode(input.cfg?.update?.models);
  const choiceSetAt = nonEmptyString(input.cfg?.update?.choiceSetAt);

  if (input.isHosted) {
    const modelsMode: UpdateChoiceMode = modelsLockedByEnv ? "off" : "auto";
    return {
      isHosted: true,
      needsChoice: false,
      showChoiceNotice: false,
      configuredArc: null,
      configuredModels: null,
      choiceSetAt: null,
      arcMode: "platform",
      modelsMode,
      modelsLockedByEnv,
      helperInstalled: false,
      pollingEnabled: !vitestBlocked,
    };
  }

  const hasOwnerChoice = choiceSetAt !== null || configuredArc !== null || configuredModels !== null;
  if (!hasOwnerChoice) {
    return {
      isHosted: false,
      needsChoice: true,
      showChoiceNotice: resolveShowChoiceNotice(true, input.snooze, nowMs),
      configuredArc: null,
      configuredModels: null,
      choiceSetAt: null,
      arcMode: "off",
      modelsMode: modelsLockedByEnv ? "off" : "auto",
      modelsLockedByEnv,
      helperInstalled,
      pollingEnabled: !vitestBlocked && !modelsLockedByEnv,
    };
  }

  const rawArc: UpdateChoiceMode = configuredArc ?? "off";
  const arcMode: ArcEffectiveMode = rawArc === "auto" && !helperInstalled ? "notify" : rawArc;
  const rawModels: UpdateChoiceMode = configuredModels ?? "auto";
  const modelsMode: UpdateChoiceMode = modelsLockedByEnv ? "off" : rawModels;

  return {
    isHosted: false,
    needsChoice: false,
    showChoiceNotice: false,
    configuredArc,
    configuredModels,
    choiceSetAt,
    arcMode,
    modelsMode,
    modelsLockedByEnv,
    helperInstalled,
    pollingEnabled: !vitestBlocked && (arcMode !== "off" || modelsMode !== "off"),
  };
}
