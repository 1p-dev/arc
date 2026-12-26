import { normalizeFastMode } from "../auto-reply/thinking.shared.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { countedChatFastMode } from "../config/sessions/chat-fast-mode.js";
import { resolveAgentConfig } from "./agent-scope.js";
import { normalizeProviderId } from "./provider-id.js";

export type FastModeState = {
  enabled: boolean;
  source: "session" | "agent" | "config" | "default";
};

export function resolveFastModeParam(extraParams: Record<string, unknown> | undefined): boolean | undefined {
  return normalizeFastMode((extraParams?.fastMode ?? extraParams?.fast_mode) as string | boolean | null | undefined);
}

function resolveConfiguredFastModeRaw(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
}): unknown {
  const modelKey = `${params.provider}/${params.model}`;
  const modelConfig = params.cfg?.agents?.defaults?.models?.[modelKey];
  return modelConfig?.params?.fastMode ?? modelConfig?.params?.fast_mode;
}

export function resolveConfiguredFastMode(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
}): boolean {
  return normalizeFastMode(resolveConfiguredFastModeRaw(params) as string | boolean | null | undefined) ?? false;
}

export function resolveFastModeState(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
  agentId?: string;
  sessionEntry?: Pick<SessionEntry, "fastMode" | "fastModeCostShown"> | undefined;
}): FastModeState {
  const sessionOverride = countedChatFastMode(params.sessionEntry);
  if (sessionOverride !== undefined) {
    return { enabled: sessionOverride, source: "session" };
  }

  const agentDefault =
    params.agentId && params.cfg ? resolveAgentConfig(params.cfg, params.agentId)?.fastModeDefault : undefined;
  if (typeof agentDefault === "boolean") {
    return { enabled: agentDefault, source: "agent" };
  }

  const configuredRaw = resolveConfiguredFastModeRaw(params);
  const configured = normalizeFastMode(configuredRaw as string | boolean | null | undefined);
  if (configured !== undefined) {
    return { enabled: configured, source: "config" };
  }

  return { enabled: false, source: "default" };
}

/**
 * The chat's own switch for a turn that starts now. Off holds whatever model answers. On is for the chat's own model:
 * a turn that starts on another one (named for this run, or standing in for the chat's) gets undefined, which leaves
 * it what the model's configuration gives.
 */
export function chatFastModeOfTurn(params: {
  entry: Pick<SessionEntry, "fastMode" | "fastModeCostShown" | "modelOverride" | "modelPromotedFrom"> | undefined;
  /** The turn runs on the model picked for the chat. */
  pinRan: boolean;
  /** The turn starts on a model that is not the chat's. */
  onOtherModel: boolean;
}): boolean | undefined {
  const { entry } = params;
  const chosen = countedChatFastMode(entry);
  if (chosen !== true) {
    return chosen;
  }
  const pickPassedOver = Boolean(entry?.modelOverride?.trim()) && !params.pinRan;
  return params.onOtherModel || pickPassedOver || entry?.modelPromotedFrom ? undefined : true;
}

/** What one attempt of the turn hands the runner for `chatFastModeOfTurn`'s answer. */
export function fastModeOfAttempt(params: {
  chat: boolean | undefined;
  turn: { provider: string; model: string };
  provider: string;
  model: string;
  /** The walk went on to this model after another, or it answers in another's place. */
  fallback: boolean;
}): { fastMode?: false; chatFastMode?: true } {
  if (params.chat === false) {
    return { fastMode: false };
  }
  const chatsModel =
    !params.fallback &&
    params.model === params.turn.model &&
    normalizeProviderId(params.provider) === normalizeProviderId(params.turn.provider);
  return params.chat && chatsModel ? { chatFastMode: true } : {};
}
