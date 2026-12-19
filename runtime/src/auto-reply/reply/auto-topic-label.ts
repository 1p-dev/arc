/**
 * Auto-rename Telegram DM forum topics on first message using LLM.
 *
 * This module provides LLM-based label generation.
 * Config resolution is in auto-topic-label-config.ts (lightweight, testable).
 * The actual topic rename call is channel-specific and handled by the caller.
 *
 * The completion itself lives in `agents/simple-completion.ts`, shared with the
 * gateway's chat auto-titler: both want one answer out of a model with no agent
 * session behind it, and only the prompt and the length cap differ. A topic
 * label is a title, so it declares the titles' routing scope: an operator's
 * "Chat titles" rule covers it, and with none it runs on the cheap model, at
 * its route entry's level (agents/routing/needs.ts).
 */
import { jobAccount } from "../../agents/model-selection.js";
import { resolveActivePoolForContext } from "../../agents/routing/active-pool.js";
import { AUTO_TITLE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { completeSimpleText } from "../../agents/simple-completion.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { getSessionProjectId } from "../../projects/store.js";

export { resolveAutoTopicLabelConfig } from "./auto-topic-label-config.js";
export type { AutoTopicLabelConfig } from "../../config/types.telegram.js";

const MAX_LABEL_LENGTH = 128;
const TIMEOUT_MS = 15_000;

export type AutoTopicLabelParams = {
  /** The user's first message text. */
  userMessage: string;
  /** System prompt for the LLM. */
  prompt: string;
  /** The full config object. */
  cfg: PlayerOneConfig;
  /** Agent ID for model resolution. */
  agentId?: string;
  /** Routed agent directory for model/auth resolution. */
  agentDir?: string;
};

/**
 * Generate a topic label using LLM.
 * Returns the generated label or null on failure.
 */
export async function generateTopicLabel(params: {
  userMessage: string;
  prompt: string;
  cfg: PlayerOneConfig;
  agentId?: string;
  agentDir?: string;
  /**
   * The DM's chat, so its label pays from the chat's pool as the chat's title does: its project is read from the key,
   * its own pool from `session`.
   */
  sessionKey?: string;
  /** The DM's session as the caller read it: the account its label runs on, and the pool it is pinned to, if any. */
  session?: {
    modelProvider?: string;
    model?: string;
    authProfileOverride?: string;
    poolId?: string;
    poolAssignedBy?: SessionPoolAssignedBy;
    poolInheritedFromOperator?: true;
  };
}): Promise<string | null> {
  const { userMessage, prompt, cfg, agentId, agentDir } = params;
  // The label stays on the account the DM's chat uses (agents/model-picks.ts),
  // and the chat is attended.
  const job = jobAccount({
    cfg,
    ...(agentId ? { agentId } : {}),
    ...(params.session ? { session: params.session } : {}),
  });
  // The chat's pool (session, agent, project, Default), as the chat titler resolves it. A project that cannot be read
  // throws: no label is made rather than one paid from another pool.
  const sessionKey = params.sessionKey?.trim();
  const projectId = sessionKey ? getSessionProjectId(sessionKey) : undefined;
  const resolvedPool = resolveActivePoolForContext({
    ...(params.session?.poolId ? { sessionPoolId: params.session.poolId } : {}),
    ...(params.session?.poolAssignedBy ? { sessionPoolAssignedBy: params.session.poolAssignedBy } : {}),
    ...(params.session?.poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
    ...(agentId ? { agentId } : {}),
    ...(projectId ? { projectId } : {}),
  });
  const poolId = resolvedPool.source === "default" ? undefined : resolvedPool.poolId;
  const text = await completeSimpleText({
    message: `${prompt}\n\n${userMessage}`,
    cfg,
    agentId,
    agentDir,
    routingScope: AUTO_TITLE_ROUTING_SCOPE,
    ...(job ? { account: job.account } : {}),
    attended: true,
    ...(poolId ? { poolId } : {}),
    ...(projectId ? { projectId } : {}),
    // No temperature, as for chat titles (auto-title/titler.ts): a model may refuse one.
    maxTokens: 100,
    timeoutMs: TIMEOUT_MS,
    logLabel: "auto-topic-label",
  });
  if (!text) {
    return null;
  }
  // Enforce max length for Telegram topic names.
  return text.slice(0, MAX_LABEL_LENGTH);
}
