/**
 * Per-agent voice configuration, and the shared voice-bot tunnel URLs.
 *
 * Voice preferences (provider, voice id, model, speed) are stored per agent in
 * a `voice-config.json` file inside that agent's workspace directory.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { emitAgentVoiceChanged } from "./voice-config-events.js";

const CONFIG_FILENAME = "voice-config.json";

/**
 * Resolve the shared voice-bot tunnel URL. Env var wins (production stays
 * deterministic); local-dev falls back to `voice.botUrl` in
 * 1p.json so `pnpm gateway:dev` — which doesn't export
 * VOICE_BOT_URL — can still bring voice up after a supervisor restart.
 * Cached after the first lookup; restart the runtime to pick up edits.
 */
type VoiceBotUrlCache = {
  botUrl?: string | null;
  publicBotUrl?: string | null;
};

// One memo per process, not one per module evaluation. The plugin loader builds
// a second graph over `player-one/plugin-sdk/*`, and these two answers gate different
// things: `getVoiceBotUrl` decides whether the tunnel client is created at all,
// while `hasVoiceBotUrl` decides what `voice.config.get` reports to the UI as
// `voiceEnabled`. Two memos filled from the file at different moments can
// disagree, and the disagreement reads as "voice is enabled but no tunnel".
const urlCache = resolveGlobalSingleton<VoiceBotUrlCache>(Symbol.for("player-one.voice.bot-url-cache"), () => ({}));

function readVoiceBotUrlFromConfig(): string | undefined {
  if (urlCache.botUrl !== undefined) {
    return urlCache.botUrl ?? undefined;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvePlayerOneConfigPath(), "utf-8")) as {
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
 * browser-facing public URL the runtime returns to the UI. Env var wins
 * (production); local-dev falls back to `voice.publicBotUrl` in
 * 1p.json so the Voice page can start a call without
 * an explicit VOICE_BOT_PUBLIC_URL export.
 */
function readVoiceBotPublicUrlFromConfig(): string | undefined {
  if (urlCache.publicBotUrl !== undefined) {
    return urlCache.publicBotUrl ?? undefined;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvePlayerOneConfigPath(), "utf-8")) as {
      voice?: { publicBotUrl?: unknown };
    };
    const url = parsed?.voice?.publicBotUrl;
    urlCache.publicBotUrl = typeof url === "string" && url.trim() ? url.trim() : null;
  } catch {
    urlCache.publicBotUrl = null;
  }
  return urlCache.publicBotUrl ?? undefined;
}

/** Clear the per-process URL memo. Tests only; the runtime restarts instead. */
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
  /** The model `audio_say` uses for `model: "narration"`, on `ttsProvider`. */
  narrationModel?: string;
  /** The ElevenLabs stability (0 to 1) `audio_say` sends for `model: "narration"` when the call sets none. */
  narrationStability?: number;
  /**
   * Fast voice (beta): a live call runs wholly on OpenAI Realtime, which hears,
   * thinks and speaks itself, instead of this agent's own model. Off unless the
   * operator turns it on; it takes effect only while OpenAI is connected for voice.
   */
  realtimeMode?: boolean;
  /**
   * The agent's call mode (voice routing plan, section 02): `realtime`, a call runs on a speech-to-speech model of the
   * Realtime list; `chained`, it listens, thinks and speaks apart. Absent: the installation's default
   * (`agents.defaults.callMode`, chained unless set). It takes the place of `realtimeMode`, which is still read for a
   * file written before it (`agentCallMode`): true is `realtime`.
   */
  callMode?: "chained" | "realtime";
  /**
   * Realtime with: the provider this agent's realtime calls run on (a provider of the Realtime list: `openai`, or `xai`
   * where the voice service runs it), on its voice page or `set_voice`. Absent: Default, the Realtime list's first row
   * that can serve, or the agent's own voice provider's row when it has one. A provider with no row that can serve now
   * leaves the call to Default, and the voice resolver's answer says why (resolver/realtime.ts).
   */
  realtimeProvider?: string;
  /**
   * The voice on `realtimeProvider`'s realtime model. Absent, or one the model does not list: the voice Default takes
   * there (the agent's own voice when the model speaks it, else the provider's default voice).
   */
  realtimeVoice?: string;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  updatedAt?: string;
};

/**
 * The live config file for a caller's layout.
 *
 * Through the canon, never a hand-built join. An explicit `PLAYER_ONE_CONFIG_PATH`
 * wins in both branches, because the live config is at that path whatever
 * state directory a caller names; without it the canon answers the config file
 * inside `stateDir`, which is what a caller passing `stateDir` means, over a
 * host-set `PLAYER_ONE_STATE_DIR`.
 */
function resolveConfigPathFor(stateDir?: string): string {
  const explicit = stateDir?.trim();
  return explicit
    ? resolvePlayerOneConfigPath({ ...process.env, PLAYER_ONE_STATE_DIR: explicit })
    : resolvePlayerOneConfigPath();
}

/**
 * Where this agent's `voice-config.json` lives.
 *
 * The workspace is `resolveAgentWorkspaceDir`'s answer and nobody else's. This
 * module used to read the config itself, take `agent.workspace` raw, and fall
 * back to `<workspacesDir>/<agentId>` -- a directory the rest of the platform
 * does not consider that agent's workspace (the authority's fallback for a
 * non-default agent is `<stateDir>/workspace-<id>`). An unreadable config makes
 * that fallback fire, which is exactly what the hand-built config path caused
 * on every host where the config home is not under the state directory.
 *
 * An unreadable config is passed to the authority as an empty one, so even then
 * the answer is the authority's default rather than a local invention.
 */
function resolveWorkspace(agentId: string, stateDir?: string): string {
  let config: PlayerOneConfig = {} as PlayerOneConfig;
  try {
    config = composeAgentsIntoConfig(
      JSON.parse(fs.readFileSync(resolveConfigPathFor(stateDir), "utf-8")) as PlayerOneConfig,
    );
  } catch {
    // No readable config: the authority's own defaults decide.
  }
  return resolveAgentWorkspaceDir(config, agentId);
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
  /** Fields to delete: an empty or null patch value is ignored, never a removal. */
  options: { remove?: ReadonlyArray<keyof AgentVoiceConfig> } = {},
): AgentVoiceConfig {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent: Engram voice configuration is fixed");
  }
  const workspace = resolveWorkspace(agentId, stateDir);
  const filePath = path.join(workspace, CONFIG_FILENAME);

  let existing: AgentVoiceConfig = {};
  try {
    existing = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    /* start fresh */
  }

  // Merge: only set non-undefined values from patch.
  const merged: AgentVoiceConfig = { ...existing };
  for (const key of options.remove ?? []) {
    delete merged[key];
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && value !== null && value !== "") {
      (merged as any)[key] = value;
    }
  }
  merged.updatedAt = new Date().toISOString();

  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  // The pages showing this agent's voice read it again (voice-config-events.ts).
  emitAgentVoiceChanged(agentId);
  return merged;
}
