/**
 * Per-agent voice configuration, and the shared voice-bot tunnel URLs.
 *
 * Voice preferences (provider, voice id, model, speed) are stored per agent in
 * a `voice-config.json` file inside that agent's workspace directory.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import {
  resolveEasyConfigPath,
  resolveEasyStateDir,
  resolveEasyWorkspacesDir,
} from "../canon/paths.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const CONFIG_FILENAME = "voice-config.json";

/**
 * Resolve the shared voice-bot tunnel URL. Env var wins (production stays
 * deterministic); local-dev falls back to `voice.botUrl` in
 * openclaw.json so `pnpm gateway:dev` — which doesn't export
 * VOICE_BOT_URL — can still bring voice up after a supervisor restart.
 * Cached after the first lookup; restart the gateway to pick up edits.
 */
type VoiceBotUrlCache = {
  botUrl?: string | null;
  publicBotUrl?: string | null;
};

// One memo per process, not one per module evaluation. The plugin loader builds
// a second graph over `easy/plugin-sdk/*`, and these two answers gate different
// things: `getVoiceBotUrl` decides whether the tunnel client is created at all,
// while `hasVoiceBotUrl` decides what `voice.config.get` reports to the UI as
// `voiceEnabled`. Two memos filled from the file at different moments can
// disagree, and the disagreement reads as "voice is enabled but no tunnel".
const urlCache = resolveGlobalSingleton<VoiceBotUrlCache>(
  Symbol.for("easy.voice.bot-url-cache"),
  () => ({}),
);

function readVoiceBotUrlFromConfig(): string | undefined {
  if (urlCache.botUrl !== undefined) return urlCache.botUrl ?? undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveEasyConfigPath(), "utf-8")) as {
      voice?: { botUrl?: unknown };
    };
    const url = parsed?.voice?.botUrl;
    urlCache.botUrl = typeof url === "string" && url.trim() ? url.trim() : null;
  } catch {
    urlCache.botUrl = null;
  }
  return urlCache.botUrl ?? undefined;
}

/**
 * Same fallback pattern as readVoiceBotUrlFromConfig but for the
 * browser-facing public URL the gateway returns to the UI. Env var wins
 * (production); local-dev falls back to `voice.publicBotUrl` in
 * openclaw.json so the Voice page can start a call without
 * an explicit VOICE_BOT_PUBLIC_URL export.
 */
function readVoiceBotPublicUrlFromConfig(): string | undefined {
  if (urlCache.publicBotUrl !== undefined) return urlCache.publicBotUrl ?? undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveEasyConfigPath(), "utf-8")) as {
      voice?: { publicBotUrl?: unknown };
    };
    const url = parsed?.voice?.publicBotUrl;
    urlCache.publicBotUrl = typeof url === "string" && url.trim() ? url.trim() : null;
  } catch {
    urlCache.publicBotUrl = null;
  }
  return urlCache.publicBotUrl ?? undefined;
}

/** Clear the per-process URL memo. Tests only; the gateway restarts instead. */
export function resetVoiceBotUrlCacheForTests(): void {
  delete urlCache.botUrl;
  delete urlCache.publicBotUrl;
}

export function getVoiceBotUrl(): string | undefined {
  return process.env.VOICE_BOT_URL?.trim() || readVoiceBotUrlFromConfig() || undefined;
}

export function getVoiceBotPublicUrl(): string | undefined {
  return process.env.VOICE_BOT_PUBLIC_URL?.trim() || readVoiceBotPublicUrlFromConfig() || undefined;
}

export function hasVoiceBotUrl(): boolean {
  return Boolean(getVoiceBotUrl());
}

export type AgentVoiceConfig = {
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsVoiceName?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  updatedAt?: string;
};

function resolveWorkspace(agentId: string, stateDir?: string): string {
  const base = stateDir?.trim() || resolveEasyStateDir();
  // Try to read the config to find the workspace path.
  try {
    const configPath = path.join(base, "openclaw.json");
    const config = composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
    const agents = config?.agents?.list;
    if (Array.isArray(agents)) {
      const agent = agents.find((a: any) => a.id === agentId);
      if (agent?.workspace) return agent.workspace;
    }
  } catch { /* fall through to default */ }
  // Workspaces are HOME-relative regardless of stateDir override (matches
  // openclaw's default-agent workspace resolver).
  return path.join(resolveEasyWorkspacesDir(), agentId);
}

export function getAgentVoiceConfig(agentId: string, stateDir?: string): AgentVoiceConfig | null {
  const workspace = resolveWorkspace(agentId, stateDir);
  const filePath = path.join(workspace, CONFIG_FILENAME);
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw) as AgentVoiceConfig;
  } catch {
    return null;
  }
}

export function setAgentVoiceConfig(
  agentId: string,
  patch: Partial<AgentVoiceConfig>,
  stateDir?: string,
): AgentVoiceConfig {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent: Engram voice configuration is fixed");
  }
  const workspace = resolveWorkspace(agentId, stateDir);
  const filePath = path.join(workspace, CONFIG_FILENAME);

  let existing: AgentVoiceConfig = {};
  try {
    existing = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch { /* start fresh */ }

  // Merge: only set non-undefined values from patch.
  const merged: AgentVoiceConfig = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && value !== null && value !== "") {
      (merged as any)[key] = value;
    }
  }
  merged.updatedAt = new Date().toISOString();

  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  return merged;
}
