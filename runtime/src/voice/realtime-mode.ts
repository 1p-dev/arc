/**
 * Fast voice (beta): a live call that runs wholly on OpenAI Realtime.
 *
 * The OpenAI model hears the caller, answers and speaks in one session, so a
 * call is faster than the chained path (transcription, this agent's own model,
 * speech), but it is not the agent's usual model and has no tools. It is a
 * per-agent choice, off unless the operator turns it on (`realtimeMode` in the
 * agent's voice config), and it takes effect only while an OpenAI voice key is
 * connected; otherwise the call runs the ordinary way.
 *
 * The gateway decides the mode here when it prepares a call and stores it on
 * the live session, where the voice-bot reads it. The browser does not choose
 * it: its request never reached the voice-bot anyway (#821).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveAgentConfig, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import {
  readPresentInstructionScopes,
  rendersInstructionHierarchy,
} from "../agents/prompt-config/instruction-files.js";
import { withholdsOperatorFacts } from "../agents/prompt/operator-section.js";
import { DEFAULT_ROLE_FILENAME } from "../agents/workspace.js";
import { OPENAI_REALTIME_DEFAULT_VOICE, realtimeVoicesFor } from "../canon/voice-speech-models.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import { loadConfig } from "../config/config.js";
import { readOperatorCardFacts } from "../infra/operator-card-facts.js";
import type { AgentVoiceConfig } from "./config.js";

/** What a fast-voice call's Realtime session is given. */
export type RealtimeVoiceSession = {
  model: string;
  voice: string;
  instructions: string;
};

/** The ceiling on the instructions: the whole of them rides every Realtime turn. */
export const REALTIME_INSTRUCTIONS_MAX_CHARS = 16_000;

const ROLE_MAX_CHARS = 4_000;
const NOTES_MAX_CHARS = 6_000;

/** Whether this agent's calls run on OpenAI Realtime: its switch is on and OpenAI is connected for voice. */
export function realtimeVoiceEnabled(
  agentVoice: AgentVoiceConfig | null | undefined,
  credentials: ReadonlyArray<{ provider: string }>,
): boolean {
  return agentVoice?.realtimeMode === true && credentials.some((credential) => credential.provider === "openai");
}

/**
 * The agent's own OpenAI voice when the catalogue's Realtime model speaks it,
 * else the default voice, else (should the model's row not list the default)
 * the row's first voice.
 */
export function realtimeVoiceFor(agentVoice: AgentVoiceConfig | null | undefined): string {
  const voices = realtimeVoicesFor("openai") ?? [];
  const voice = agentVoice?.ttsProvider === "openai" ? agentVoice.ttsVoiceId?.trim().toLowerCase() : undefined;
  if (voice && voices.includes(voice)) {
    return voice;
  }
  return voices.length === 0 || voices.includes(OPENAI_REALTIME_DEFAULT_VOICE)
    ? OPENAI_REALTIME_DEFAULT_VOICE
    : voices[0];
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max).trimEnd()}\n…`;
}

async function readRole(workspaceDir: string): Promise<string | undefined> {
  try {
    const role = (await fs.readFile(path.join(workspaceDir, DEFAULT_ROLE_FILENAME), "utf-8")).trim();
    return role || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Realtime session's instructions: who the agent is, its role and
 * standing instructions, and what the operator's card says about them, as the
 * agent's own prompt would carry them (notes withheld wherever that prompt
 * withholds them). The tool and file guidance of the full prompt is left out:
 * this session has neither.
 */
export async function buildRealtimeVoiceInstructions(params: {
  agentId: string;
  sessionKey?: string;
}): Promise<string> {
  const cfg = loadConfig();
  const agentName = resolveAgentConfig(cfg, params.agentId)?.name?.trim() || params.agentId;
  const workspaceDir = resolveAgentWorkspaceDir(cfg, params.agentId);
  const sessionKey = params.sessionKey?.trim() ?? "";

  const sections: string[] = [
    [
      `You are ${agentName}, an agent in the operator's Easy workspace, talking with them on a live voice call.`,
      "This call runs on OpenAI Realtime: you hear, think and speak yourself, and you have no tools, files or memory search here.",
      "When something needs those, say so in a sentence and suggest they ask you in the chat, where you can do it.",
      "Keep replies short and spoken: no lists, headings or markdown.",
    ].join(" "),
  ];

  const role = await readRole(workspaceDir);
  if (role) {
    sections.push(`## Your role\n\n${clip(role, ROLE_MAX_CHARS)}`);
  }

  const scopes = await readPresentInstructionScopes({
    sessionKey,
    workspaceDir,
    includeAgentScope: rendersInstructionHierarchy({
      agentId: params.agentId,
      sandboxed: isAgentJailed(params.agentId),
    }),
  });
  if (scopes.length > 0) {
    sections.push(
      ["## Your standing instructions", ...scopes.map((scope) => `### ${scope.heading}\n\n${scope.content}`)].join(
        "\n\n",
      ),
    );
  }

  const facts = readOperatorCardFacts();
  if (facts?.name || facts?.agentNotes) {
    const withheld = withholdsOperatorFacts({ agentId: params.agentId, sessionKey: sessionKey || undefined });
    const lines = [facts.name ? `The operator is ${facts.name}.` : ""];
    if (!withheld && facts.agentNotes?.trim()) {
      lines.push(clip(facts.agentNotes, NOTES_MAX_CHARS));
    }
    const body = lines.filter(Boolean).join("\n\n");
    if (body) {
      sections.push(`## About the operator\n\n${body}`);
    }
  }

  return clip(sections.join("\n\n"), REALTIME_INSTRUCTIONS_MAX_CHARS);
}

/**
 * The Realtime session a call on this agent gets, or undefined when the call
 * runs the ordinary way: the switch is off, OpenAI is not connected for voice,
 * or the model catalogue names no OpenAI speech-to-speech model.
 */
export async function resolveRealtimeVoiceSession(params: {
  agentId: string;
  sessionKey?: string;
  agentVoice: AgentVoiceConfig | null | undefined;
  credentials: ReadonlyArray<{ provider: string }>;
}): Promise<RealtimeVoiceSession | undefined> {
  if (!realtimeVoiceEnabled(params.agentVoice, params.credentials)) {
    return undefined;
  }
  const model = curatedDefaultFor("openai", "realtime-voice");
  if (!model) {
    return undefined;
  }
  return {
    model,
    voice: realtimeVoiceFor(params.agentVoice),
    instructions: await buildRealtimeVoiceInstructions({ agentId: params.agentId, sessionKey: params.sessionKey }),
  };
}
