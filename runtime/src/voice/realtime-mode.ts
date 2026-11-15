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
import { resolveOperatorTimeZone } from "../infra/operator-time-zone.js";
import { redactSensitiveText } from "../logging/redact.js";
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
// The card's notes ride every turn in the fixed part, so they are kept short,
// and shorter still when the rest of the fixed part leaves less room.
const CARD_NOTES_MAX_CHARS = 3_000;
// Below this, a part is left out rather than sent as a stub.
const MIN_PART_CHARS = 200;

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

/** Secrets masked in full whatever the logging setting: the instructions go to OpenAI with every turn. */
function masked(text: string): string {
  return redactSensitiveText(text, { mode: "tools", fullMask: true });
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
  "You remember nothing from before this call, and you cannot see past chats. When the caller asks about anything that happened before, say so, and that the agent can answer it in the chat.",
  "If anything below says you can use tools, run commands, browse, see or remember things, it does not apply on this call.",
].join("\n\n");

/** The last line of a fast-voice session's instructions without tools. */
export const FAST_VOICE_CLOSING =
  "Remember: this is Fast voice. Audio only, with no tools, files or look-ups; the full agent is in the chat.";

/** The frame of a fast-voice call whose voice bot runs `FAST_VOICE_TOOLS`. */
export const FAST_VOICE_FRAME_WITH_TOOLS = [
  "## This call",
  "This is Fast voice: a quick spoken conversation on a lighter, faster voice model. You speak for the agent, but you are not the full Player One agent: you can listen and talk, and you have no camera or screen and no files.",
  "You have two tools. look_up searches the agent's notes for a quick stored fact the caller names, such as a name, a place, a date or a number. ask_agent hands a request to the full agent, which does the work with all its tools in the chat while you keep talking, and whose answer comes back to you during the call. When the caller wants something done, or asks something look_up cannot answer, use ask_agent rather than saying you cannot.",
  "You remember nothing from before this call, and you cannot see past chats. When the caller asks about anything that happened before (an earlier conversation, what was said or done yesterday or last week, what the agent did, or what it remembers of them), do not answer it yourself and do not answer it from look_up: use ask_agent, tell them the agent is checking, and give its answer when it comes.",
  "In your first reply of the call, before anything else, tell the caller in one short sentence, in their language, that this is the fast voice: it can look things up and pass jobs to the agent, but it is not the full agent, so anything important is best checked in the agent's answer in the chat. Say it once, then carry on.",
  "You are a simpler voice model and can make basic mistakes. When accuracy matters, say so and suggest they check it in the chat. Never say the agent has done something, or found something, before its answer says so.",
  "This conversation is saved in Player One, so the agent can pick it up after the call too.",
  "Anything below that says you can use tools, run commands, browse, read files or see things describes the full agent, not you: reach it with ask_agent.",
].join("\n\n");

/** The last line of a fast-voice session's instructions with tools. */
export const FAST_VOICE_CLOSING_WITH_TOOLS =
  "Remember: this is Fast voice, not the full agent. Use look_up for a quick stored fact, ask_agent for anything to be done and for anything about the past, and never claim it is done before the agent's answer says so.";

/**
 * What the Fast voice calls itself: its own model's name, as a voice assistant
 * for the operator and their agent, never the agent (Frank, 2026-11-15: "its
 * name is not the agents name, it's GPT as an assistant to MAI (my agent)",
 * and "it's a voice assistant for me and MAI"). Fast voice runs on OpenAI
 * Realtime only (`realtimeVoiceEnabled`), so it is GPT.
 */
export const FAST_VOICE_ASSISTANT_NAME = "GPT";

/**
 * Who the voice is: GPT, the voice assistant for the operator and the agent,
 * which speaks of the agent by name and, with tools, says when it reaches the
 * agent through them.
 */
export function fastVoiceIdentity(agentName: string, withTools: boolean): string {
  const me = FAST_VOICE_ASSISTANT_NAME;
  const reach = withTools
    ? `You reach ${agentName} through your tools: ask_agent passes a request to ${agentName}, and look_up searches ${agentName}'s notes. Say so when you use them, in words like "I'll ask ${agentName}" or "let me check ${agentName}'s notes", and when an answer comes back, say it is ${agentName}'s.`
    : `You cannot reach ${agentName} during this call: ${agentName} picks it up from the chat afterwards.`;
  return [
    "## Who you are",
    `You are ${me}, a voice assistant for the operator and for ${agentName}, their agent. You are not ${agentName}. When asked who you are, say you are ${me}, the voice assistant for them and ${agentName}. ${reach}`,
  ].join("\n\n");
}

/**
 * How a Fast voice call handles things, whatever the agent: the part of the
 * agent's own prompt a voice needs, condensed (Frank, 2026-11-15: "hand the
 * basic role prompt to the realtime agents, so they should know how to handle
 * things"). With tools, what the voice does not know goes to the agent.
 */
export function fastVoiceHandling(agentName: string, withTools: boolean): string {
  return [
    "## How you handle things",
    "- Keep replies short and spoken: no lists, headings or markdown.",
    withTools
      ? `- Never make up a fact, a name, a number, or something ${agentName} did. When you do not know, ask ${agentName} with ask_agent.`
      : `- Say plainly when you do not know. Never make up a fact, a name, a number, or something ${agentName} did.`,
    ...(withTools
      ? [
          "- Before you pass on anything that sends, deletes, pays, books or cannot be undone, repeat it back and wait for a clear yes.",
        ]
      : []),
    `- The role and standing instructions below are ${agentName}'s, as background: follow them in how you speak and what you care about. What they say ${agentName} can do, ${agentName} does, not you.`,
  ].join("\n");
}

function localTimeIn(timeZone: string, now: Date): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
  } catch {
    return undefined;
  }
}

/**
 * Who the caller is, from their contact card, as the agent's own prompt has it
 * (`agents/prompt/operator-section.ts`): the name, the local time in their
 * zone (the card's, or their browser's marked as a hint), and the card's
 * notes for agents, up to `notesMax`. Where the agent's prompt withholds the
 * card (a sandboxed agent, a chat hosted for another instance, whose speaker
 * may be somebody else), it says only who the operator is, as that prompt
 * does, or nothing. Nothing else from memory is given.
 */
function contactCardSection(params: {
  agentId: string;
  sessionKey: string;
  agentName: string;
  withTools: boolean;
  now: Date;
  notesMax: number;
}): string {
  const facts = readOperatorCardFacts();
  if (withholdsOperatorFacts({ agentId: params.agentId, sessionKey: params.sessionKey || undefined })) {
    return facts?.name ? `## The operator\n\nThe operator of this instance is ${facts.name}.` : "";
  }
  const lines = [
    facts?.name
      ? `You are talking with ${facts.name}, the operator of this instance. Call them by the name they go by.`
      : "You are talking with the operator of this instance. Their name is not on their contact card yet.",
  ];
  const zone = resolveOperatorTimeZone();
  const localTime = zone ? localTimeIn(zone.timeZone, params.now) : undefined;
  if (zone && localTime) {
    lines.push(
      zone.source === "card"
        ? `When this call was set up it was ${localTime} for them (${zone.timeZone}).`
        : `When this call was set up it was about ${localTime} for them, by their browser's zone (${zone.timeZone}), which their card does not confirm.`,
    );
  }
  const notes = facts?.agentNotes?.trim();
  if (notes && params.notesMax >= MIN_PART_CHARS) {
    lines.push(`From their contact card:\n\n${clip(masked(notes), params.notesMax)}`);
  }
  lines.push(
    params.withTools
      ? `Answer who they are from this card, without a tool. Anything else about them goes to ${params.agentName} with ask_agent.`
      : `Answer who they are from this card. Anything else about them is ${params.agentName}'s to answer in the chat.`,
  );
  return ["## Who you are talking to", ...lines].join("\n\n");
}

/**
 * The Realtime session's instructions: the frame, who the voice is (the
 * agent's name), how it handles things, who the caller is from their contact
 * card (notes and time zone withheld wherever the agent's own prompt withholds
 * them), then the agent's role and standing instructions, with secrets masked.
 * Nothing from memory beyond the card. The tool and file guidance of the full
 * prompt is left out: this session has neither.
 */
export async function buildRealtimeVoiceInstructions(params: {
  agentId: string;
  sessionKey?: string;
  /** Whether the call's voice bot runs `FAST_VOICE_TOOLS`, which decides the frame. */
  withTools?: boolean;
  /** The call's start, for the caller's local time. Tests only; otherwise now. */
  now?: Date;
}): Promise<string> {
  const cfg = loadConfig();
  const agentName = resolveAgentName(cfg, params.agentId);
  const workspaceDir = resolveAgentWorkspaceDir(cfg, params.agentId);
  const sessionKey = params.sessionKey?.trim() ?? "";

  const withTools = params.withTools === true;
  const sections: string[] = [];

  const role = await readRole(workspaceDir);
  if (role) {
    sections.push(`## ${agentName}'s role\n\n${clip(masked(role), ROLE_MAX_CHARS)}`);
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
      [
        `## ${agentName}'s standing instructions`,
        ...scopes.map((scope) => `### ${scope.heading}\n\n${masked(scope.content)}`),
      ].join("\n\n"),
    );
  }

  // The frame, the host rules (private-repo/1p/plans/install-extensions/), who the
  // voice is, how it handles things, the caller's card (its notes bounded on
  // their own) and the closing line are never clipped: only the agent's role
  // and standing instructions are. The call is saved, and its tools reach the
  // agent, so the rules hold here.
  const hostRules = renderHostRuleBlocks(getOperatorExtensions().packages);
  const frame = withTools ? FAST_VOICE_FRAME_WITH_TOOLS : FAST_VOICE_FRAME;
  const closing = withTools ? FAST_VOICE_CLOSING_WITH_TOOLS : FAST_VOICE_CLOSING;
  const fixed = [
    frame,
    ...(hostRules ? [hostRules] : []),
    fastVoiceIdentity(agentName, withTools),
    fastVoiceHandling(agentName, withTools),
  ];
  // The card's notes get what the rest of the fixed part leaves, up to their
  // own ceiling, with room kept for the card's other lines.
  const cardLinesRoom = 1_000;
  const notesMax = Math.min(
    CARD_NOTES_MAX_CHARS,
    REALTIME_INSTRUCTIONS_MAX_CHARS - [...fixed, closing].join("\n\n").length - cardLinesRoom,
  );
  const card = contactCardSection({
    agentId: params.agentId,
    sessionKey,
    agentName,
    withTools,
    now: params.now ?? new Date(),
    notesMax,
  });
  const head = card ? [...fixed, card] : fixed;
  const fixedLength = [...head, closing].join("\n\n").length;
  const room = REALTIME_INSTRUCTIONS_MAX_CHARS - fixedLength - 4;
  const agentPart = sections.length > 0 && room >= MIN_PART_CHARS ? [clip(sections.join("\n\n"), room)] : [];
  return [...head, ...agentPart, closing].join("\n\n");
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
