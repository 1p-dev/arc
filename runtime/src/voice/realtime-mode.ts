/**
 * Fast voice (beta): a live call that runs wholly on OpenAI Realtime.
 *
 * The OpenAI model hears the caller, answers and speaks in one session, so a
 * call is faster than the chained path (transcription, this agent's own model,
 * speech), but it is not the agent's usual model: it reaches the agent only
 * through two tools (`fast-voice-tools.ts`), on a voice bot that runs them. It is a
 * per-agent choice, off unless the operator turns it on (`realtimeMode` in the
 * agent's voice config), and it takes effect only while OpenAI's connection
 * can serve voice (voice/connection.ts); otherwise the call runs the ordinary way.
 *
 * The gateway decides the mode here when it prepares a call and stores it on
 * the live session, where the voice-bot reads it. The browser does not choose
 * it: its request never reached the voice-bot anyway (#821).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveAgentName } from "../agents/agent-name.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import {
  readPresentInstructionScopes,
  rendersInstructionHierarchy,
} from "../agents/prompt-config/instruction-files.js";
import { withholdsOperatorFacts } from "../agents/prompt/operator-section.js";
import { DEFAULT_ROLE_FILENAME } from "../agents/workspace.js";
import { OPENAI_REALTIME_DEFAULT_VOICE, realtimeVoicesFor } from "../canon/voice-speech-models.js";
import { loadConfig } from "../config/config.js";
import { readOperatorCardFacts } from "../infra/operator-card-facts.js";
import { renderHostRuleBlocks } from "../plugins/operator-extensions/host-rules.js";
import { getOperatorExtensions } from "../plugins/operator-extensions/state.js";
import type { AgentVoiceConfig } from "./config.js";
import { FAST_VOICE_TOOLS, type FastVoiceTool } from "./fast-voice-tool-specs.js";
import { defaultVoiceModelFor } from "./voice-models.js";

/** What a fast-voice call's Realtime session is given. */
export type RealtimeVoiceSession = {
  model: string;
  voice: string;
  instructions: string;
  /** What the model may call, in no provider's format: the voice bot runs each over the tunnel. Empty for a voice bot that cannot. */
  tools: FastVoiceTool[];
};

/** The ceiling on the instructions: the whole of them rides every Realtime turn. */
export const REALTIME_INSTRUCTIONS_MAX_CHARS = 16_000;

const ROLE_MAX_CHARS = 4_000;
const NOTES_MAX_CHARS = 6_000;

/** Whether this agent's calls run on OpenAI Realtime: its switch is on and OpenAI's connection can serve voice. */
export function realtimeVoiceEnabled(
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
): boolean {
  return agentVoice?.realtimeMode === true && connectedProviders.includes("openai");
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
 * What every fast-voice call is told first, whatever the agent: it is a
 * lighter voice model speaking for the agent, not the agent, and it says so to
 * the caller in its first reply, so nobody takes it for the full agent (Frank,
 * 2026-11-15). Two versions, by what the connected voice bot can run: with
 * `FAST_VOICE_TOOLS` it reaches the agent through them; without, it is only
 * for conversation and notes. Each frames the agent's own role and
 * instructions that follow, and its closing line repeats it after them, so an
 * agent whose role says it can run commands is still told what holds here.
 */
export const FAST_VOICE_FRAME = [
  "## This call",
  "This is Fast voice: an audio-only conversation. You can only listen and talk. You have no tools, no camera or screen, no files, and nothing you can look up or do.",
  "Fast voice is not part of the Player One agent system. It is only for conversation and for gathering notes. The full agent, with its tools and memory, is in the normal chat or the normal voice mode. When the caller asks you to do something, look something up, use a tool or see something, or asks what you are, say so plainly and suggest they ask in the chat or the normal voice mode.",
  "In your first reply of the call, before anything else, tell the caller in one short sentence, in their language, that this is the fast voice: it can talk and take notes for the agent, but it is not the full agent and cannot look things up or do things. Say it once, then carry on.",
  "This conversation is saved in Player One, so after the call the full agent can pick it up and act on it. That is how to get things done here: when you explain what Fast voice is, or when they ask for something you cannot do, tell them, in words like: tell me now, and your agent can take it from there after the call.",
  "You are a simpler voice model and can make basic mistakes. When accuracy matters, say so and suggest they check it in the chat.",
  "If anything below says you can use tools, run commands, browse, see or remember things, it does not apply on this call.",
].join("\n\n");

/** The last line of a fast-voice session's instructions without tools. */
export const FAST_VOICE_CLOSING =
  "Remember: this is Fast voice. Audio only, with no tools, files or look-ups; the full agent is in the chat.";

/** The frame of a fast-voice call whose voice bot runs `FAST_VOICE_TOOLS`. */
export const FAST_VOICE_FRAME_WITH_TOOLS = [
  "## This call",
  "This is Fast voice: a quick spoken conversation on a lighter, faster voice model. You speak for the agent, but you are not the full Player One agent: you can listen and talk, and you have no camera or screen and no files.",
  "You have two tools. look_up searches the agent's memory for a quick fact. ask_agent hands a request to the full agent, which does the work with all its tools in the chat while you keep talking, and whose answer comes back to you during the call. When the caller wants something done, or asks something look_up cannot answer, use ask_agent rather than saying you cannot.",
  "In your first reply of the call, before anything else, tell the caller in one short sentence, in their language, that this is the fast voice: it can look things up and pass jobs to the agent, but it is not the full agent, so anything important is best checked in the agent's answer in the chat. Say it once, then carry on.",
  "You are a simpler voice model and can make basic mistakes. When accuracy matters, say so and suggest they check it in the chat. Never say the agent has done something, or found something, before its answer says so.",
  "This conversation is saved in Player One, so the agent can pick it up after the call too.",
  "Anything below that says you can use tools, run commands, browse, read files or see things describes the full agent, not you: reach it with ask_agent.",
].join("\n\n");

/** The last line of a fast-voice session's instructions with tools. */
export const FAST_VOICE_CLOSING_WITH_TOOLS =
  "Remember: this is Fast voice, not the full agent. Use look_up for a quick fact and ask_agent for anything to be done, and never claim it is done before the agent's answer says so.";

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
  /** Whether the call's voice bot runs `FAST_VOICE_TOOLS`, which decides the frame. */
  withTools?: boolean;
}): Promise<string> {
  const cfg = loadConfig();
  const agentName = resolveAgentName(cfg, params.agentId);
  const workspaceDir = resolveAgentWorkspaceDir(cfg, params.agentId);
  const sessionKey = params.sessionKey?.trim() ?? "";

  const sections: string[] = [
    `You speak as ${agentName}, with the operator, using the role and instructions below as background. Keep replies short and spoken: no lists, headings or markdown.`,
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

  // The frame, the host rules (private-repo/1p/plans/install-extensions/) and the closing
  // line are never clipped: only the agent's part is. The call is saved, and
  // its tools reach the agent, so the rules hold here.
  const hostRules = renderHostRuleBlocks(getOperatorExtensions().packages);
  const frame = params.withTools ? FAST_VOICE_FRAME_WITH_TOOLS : FAST_VOICE_FRAME;
  const closing = params.withTools ? FAST_VOICE_CLOSING_WITH_TOOLS : FAST_VOICE_CLOSING;
  const head = hostRules ? [frame, hostRules] : [frame];
  const fixedLength = [...head, closing].join("\n\n").length;
  const room = Math.max(0, REALTIME_INSTRUCTIONS_MAX_CHARS - fixedLength - 4);
  return [...head, clip(sections.join("\n\n"), room), closing].join("\n\n");
}

/**
 * The Realtime session a call on this agent gets, or undefined when the call
 * runs the ordinary way: the switch is off, OpenAI is not connected for voice,
 * or neither the installation's voice models nor the model catalogue name an
 * OpenAI speech-to-speech model.
 */
export async function resolveRealtimeVoiceSession(params: {
  agentId: string;
  sessionKey?: string;
  agentVoice: AgentVoiceConfig | null | undefined;
  /** The voice providers whose connection can serve voice now (voice/connection.ts). */
  connectedProviders: readonly string[];
  /** Whether the connected voice bot runs Fast voice's tools (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS`). */
  toolsSupported?: boolean;
}): Promise<RealtimeVoiceSession | undefined> {
  if (!realtimeVoiceEnabled(params.agentVoice, params.connectedProviders)) {
    return undefined;
  }
  const model = defaultVoiceModelFor(loadConfig(), "realtimeVoice", "openai");
  if (!model) {
    return undefined;
  }
  return {
    model,
    voice: realtimeVoiceFor(params.agentVoice),
    instructions: await buildRealtimeVoiceInstructions({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      withTools: params.toolsSupported === true,
    }),
    tools: params.toolsSupported === true ? [...FAST_VOICE_TOOLS] : [],
  };
}
