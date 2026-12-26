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
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import { DEFAULT_ROLE_FILENAME } from "../agents/workspace.js";
import type { VoiceBotSupports } from "../canon/voice-speech-models.js";
import { loadConfig } from "../config/config.js";
import { readOperatorCardFacts } from "../infra/operator-card-facts.js";
import { resolveOperatorTimeZone } from "../infra/operator-time-zone.js";
import { redactSensitiveText } from "../logging/redact.js";
import { renderHostRuleBlocks } from "../plugins/operator-extensions/host-rules.js";
import { getOperatorExtensions } from "../plugins/operator-extensions/state.js";
import type { AgentVoiceConfig } from "./config.js";
import { FAST_VOICE_ASSISTANT_NAME, fastVoiceCues, fastVoiceOpening } from "./fast-voice-opening.js";
import {
  FAST_VOICE_END_CALL_TOOL,
  FAST_VOICE_SET_LANGUAGE_TOOL,
  FAST_VOICE_TOOLS,
  type FastVoiceTool,
} from "./fast-voice-tool-specs.js";
import { buildRealtimeVoiceContext, type RealtimeVoiceContext } from "./realtime-context.js";
import type { VoicePassedBy } from "./resolver/answer.js";
import { realtimeCallChoice } from "./resolver/realtime.js";

/** What a fast-voice call's Realtime session is given. */
export type RealtimeVoiceSession = {
  /** The provider the realtime model runs on: OpenAI, or xAI on a voice-bot that runs it (resolver/realtime.ts). */
  provider: string;
  model: string;
  voice: string;
  /**
   * The level that chose the row: the agent's own Realtime with (`agent`), else who chose realtime, its own call mode
   * (`call-mode`) or the installation's (`config`).
   */
  decidedBy: "agent" | "call-mode" | "config";
  /** The provider the agent's Realtime with names, when it could not serve and the call runs as Default: why. */
  passedBy?: VoicePassedBy;
  instructions: string;
  /** What the model may call, in no provider's format: the voice bot runs each over the tunnel. Empty for a voice bot that cannot. */
  tools: FastVoiceTool[];
  /**
   * The opening in English, which a voice bot that predates the call's cues (`connectionCues`) says on every
   * connection of the call, then "I'm listening"; only to a voice bot that speaks the opening. It goes once the shared
   * voice bot reads `connectionCues`.
   */
  opening?: string;
  /**
   * What the voice bot says while a new call connects, in order and in the call's language: the opening, then "I'm
   * listening" (`fastVoiceCues`); only to a voice bot that speaks the opening. The call's `connectionCues`
   * (connection-cues.ts).
   */
  cues?: string[];
  /** The recent part of the call's chat, which the voice bot replays as the conversation's earlier turns. */
  context?: RealtimeVoiceContext;
};

/** The ceiling on the instructions: the whole of them rides every Realtime turn. */
export const REALTIME_INSTRUCTIONS_MAX_CHARS = 16_000;

const ROLE_MAX_CHARS = 4_000;
// The card's notes ride every turn in the fixed part, so they are kept short,
// and shorter still when the rest of the fixed part leaves less room.
const CARD_NOTES_MAX_CHARS = 3_000;
// Below this, a part is left out rather than sent as a stub.
const MIN_PART_CHARS = 200;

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
 * lighter voice model speaking for the agent, not the agent. The caller hears
 * that in a few words from the voice bot's connection cue (`startup_cues` in
 * `bot.py`, Frank, 2026-11-16: "that's a long preamble.. it should replace the
 * original thing we have at bot startup"), so the voice opens with no warning
 * of its own and says what it is only when asked. Two versions, by what the connected voice bot can run: with
 * `FAST_VOICE_TOOLS` it reaches the agent through them; without, it is only
 * for conversation and notes. Each frames the agent's own role and
 * instructions that follow, and its closing line repeats it after them, so an
 * agent whose role says it can run commands is still told what holds here.
 */
export const FAST_VOICE_FRAME = [
  "## This call",
  "This is Fast voice: an audio-only conversation. You can only listen and talk. You have no tools, no camera or screen, no files, and nothing you can look up or do.",
  "Fast voice is not part of the Arc agent system. It is only for conversation and for gathering notes. The full agent, with its tools and memory, is in the normal chat or the normal voice mode. When the caller asks you to do something, look something up, use a tool or see something, or asks what you are, say so plainly and suggest they ask in the chat or the normal voice mode.",
  "This conversation is saved in Arc, so after the call the full agent can pick it up and act on it. That is how to get things done here: when you explain what Fast voice is, or when they ask for something you cannot do, tell them, in words like: tell me now, and your agent can take it from there after the call.",
  "You are a simpler voice model and can make basic mistakes. When accuracy matters, say so and suggest they check it in the chat.",
  "Apart from the recent part of this chat you may have been given, you remember nothing from before this call, and you cannot see other chats. When the caller asks about anything that happened before and is not in what you were given, never guess at it: say so, and that the agent can answer it in the chat.",
  "If anything below says you can use tools, run commands, browse, see or remember things, it does not apply on this call.",
].join("\n\n");

/** The last line of a fast-voice session's instructions without tools. */
export const FAST_VOICE_CLOSING =
  "Remember: this is Fast voice. Audio only, with no tools, files or look-ups; the full agent is in the chat.";

/** The frame of a fast-voice call whose voice bot runs `FAST_VOICE_TOOLS`. */
export const FAST_VOICE_FRAME_WITH_TOOLS = [
  "## This call",
  "This is Fast voice: a quick spoken conversation on a lighter, faster voice model. You speak for the agent, but you are not the full Arc agent: you can listen and talk, and you have no camera or screen and no files.",
  "You have two tools. look_up searches the agent's notes for a quick stored fact the caller names, such as a name, a place, a date or a number. ask_agent hands a request to the full agent, which does the work with all its tools in the chat while you keep talking, and whose answer comes back to you during the call. When the caller wants something done, or asks something look_up cannot answer, use ask_agent rather than saying you cannot.",
  "Apart from the recent part of this chat you may have been given, you remember nothing from before this call, and you cannot see other chats. When the caller asks about anything that happened before and is not in what you were given (an earlier part of this chat, another conversation, what was said or done yesterday or last week, what the agent did, or what it remembers of them), never guess at it, and do not answer it from look_up: use ask_agent, and give its answer when it comes.",
  "You are a simpler voice model and can make basic mistakes. When accuracy matters, say so and suggest they check it in the chat. Never say the agent has done something, or found something, before its answer says so.",
  "This conversation is saved in Arc, so the agent can pick it up after the call too.",
  "Anything below that says you can use tools, run commands, browse, read files or see things describes the full agent, not you: reach it with ask_agent.",
].join("\n\n");

/** The last line of a fast-voice session's instructions with tools. */
export const FAST_VOICE_CLOSING_WITH_TOOLS =
  "Remember: you are Fast Chat, not the full agent. When you already know the answer, just give it. Use look_up for a quick stored fact, and ask_agent for anything to be done and for anything about the past that is not in the recent part of this chat you were given; never claim it is done before the agent's answer says so.";

/**
 * How the call opens, for the model: when the voice bot speaks the opening
 * (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT`), the caller has heard it and
 * the model does not introduce itself again; otherwise the model says it in
 * its first reply. Either way it says what it is and can do only when asked.
 */
export function openingSection(params: { opening: string; spokenByVoiceBot: boolean; withTools: boolean }): string {
  const opened = params.spokenByVoiceBot
    ? `When the call connected, the caller heard you say: "${params.opening}" So do not introduce yourself again or open with a warning: answer what they say.`
    : `In your first reply, before anything else, say: "${params.opening}" Say it once, then answer what they say.`;
  const asked = params.withTools
    ? "When they ask what you are or what you can do, tell them plainly: you can look things up and pass jobs to the agent, but you are not the full agent, so anything important is best checked in the agent's answer in the chat."
    : "When they ask what you are or what you can do, tell them plainly that you can talk and take notes for the agent, but you are not the full agent and cannot look things up or do things.";
  return ["## How the call opens", `${opened} ${asked}`].join("\n\n");
}

/**
 * Who the voice is: Fast Chat, a quick voice for the operator that checks
 * things with the agent, which speaks of the agent by name and, with tools,
 * says whose an answer is. When it speaks before answering is
 * `fastVoiceAnswering`'s alone.
 */
export function fastVoiceIdentity(agentName: string, withTools: boolean): string {
  const me = FAST_VOICE_ASSISTANT_NAME;
  const reach = withTools
    ? `You reach ${agentName} through your tools: ask_agent passes a request to ${agentName}, and look_up searches ${agentName}'s notes. When an answer comes back, say it is ${agentName}'s.`
    : `You cannot reach ${agentName} during this call: ${agentName} picks it up from the chat afterwards.`;
  return [
    "## Who you are",
    `You are ${me}, a quick voice for the operator that checks things with ${agentName}, their agent. You are not ${agentName}. When asked who you are, say you are ${me}, and that you check things with ${agentName}. ${reach}`,
  ].join("\n\n");
}

/**
 * What the voice is told of the chat's recent part it was given: that it is
 * only the recent part, to answer from it, and never to guess at the rest
 * (Frank, 2026-11-16: "it should know it's not got the whole conversation").
 * What it says before answering is `fastVoiceAnswering`'s alone.
 */
export function recentChatSection(context: RealtimeVoiceContext, agentName: string, withTools: boolean): string {
  const count = context.messages.length;
  const what = [
    count > 0 ? `the last ${count === 1 ? "message" : `${count} messages`} of this chat` : "",
    context.summary ? "a summary of what came before them" : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const rest = withTools
    ? `Anything older, or not in them, you do not know: never guess at it, ask ${agentName} with ask_agent.`
    : `Anything older, or not in them, you do not know: never guess at it, say ${agentName} can answer it in the chat.`;
  return [
    "## This chat so far",
    `You were given ${what}, as the turns before this call. Its assistant turns are what ${agentName} said (or a voice on an earlier call), not your own words. That is only the recent part of the chat, not all of it. ${rest}`,
  ].join("\n\n");
}

/**
 * What the voice is told of its own hang-up, when its voice bot runs
 * `end_call` (Frank, 2026-11-16: "it needs to know it can use it").
 */
export const FAST_VOICE_END_CALL_LINE =
  '- You can end the call yourself with end_call. When the caller clearly says goodbye or asks you to hang up, say a short goodbye, then call end_call; never tell them to press a button. A thank-you or an "okay" is not a goodbye: carry on. Never end the call on your own in the middle of the conversation, and while a request is with the agent, end it only when the caller says goodbye. If an answer from ask_agent has not come back yet when they do, tell them the agent will reply in the chat, then end the call.';

/**
 * What the voice is told of its own language switch, when its voice bot runs
 * `set_language` (a call on mai, 2026-11-17: the agent agreed to French and
 * the voice went on in English). The agent decides; the voice switches.
 */
export const FAST_VOICE_LANGUAGE_LINE =
  "- When the caller asks for the call in another language, ask the agent with ask_agent. Once its answer agrees, call set_language with that language, then speak and listen in it. Never switch on your own.";

/** What the call's voice bot does beyond look_up and ask_agent: the voice is told of each only when it does. */
export type FastVoiceBotAbilities = {
  /** `end_call` (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL`). */
  endCall?: boolean;
  /** The agent's mid-call updates (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE`). */
  updates?: boolean;
  /** `set_language` (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE`). */
  language?: boolean;
};

/**
 * When the voice speaks before it answers, the only rule on it (Frank,
 * 2026-11-16, after "let me check what came just before this" with the answer
 * in hand: "if it has the answer it should just continue, make the 'filler'
 * instructions simple and sensible"). It answers what it knows at once, says
 * one short line only as it calls a tool, and never talks about its own
 * context or instructions.
 */
export function fastVoiceAnswering(agentName: string, withTools: boolean): string[] {
  return [
    `- If you already know the answer, from the recent chat, the contact card or this call, just answer. No "let me check", no "one moment", and no talk of the chat or its history.`,
    ...(withTools
      ? [
          `- Only when you call a tool, say one short natural line first, like "Let me ask ${agentName}" or "One sec", then call it.`,
        ]
      : []),
    "- Never describe your own context or instructions to the caller.",
  ];
}

/**
 * What the voice hands over rather than answers itself (Frank's call on mai, 2026-11-16: asked
 * to have "the whole conversation in French", the voice answered "That's Wanda's choice... want
 * me to tell her?" and never passed it on). Whatever the caller wants the agent to do or change
 * goes to the agent; the voice answers only what it knows.
 */
export function fastVoiceHandsOver(agentName: string): string {
  return `- Never make up a fact, a name, a number, or something ${agentName} did. When you do not know, ask ${agentName} with ask_agent, rather than telling the caller to find it out themselves; anything the caller wants ${agentName} to do or change, its language included, goes to ${agentName} too, at once.`;
}

/**
 * What the voice is told of the updates the agent sends it mid-call (`realtime-update.ts`):
 * the agent's reply to something other than a request the voice is waiting on, such as a
 * teammate's result, or an answer that took longer than the voice waited.
 */
export function fastVoiceUpdateLine(agentName: string): string {
  return `- ${agentName} may send you an update during the call, marked as one: a teammate's result, or an answer that took longer than you waited. Tell the caller once, briefly and in your own words, starting with "${agentName} says", at the next pause. Do not ask ${agentName} for it again.`;
}

/**
 * How a Fast voice call handles things, whatever the agent: the part of the
 * agent's own prompt a voice needs, condensed (Frank, 2026-11-15: "hand the
 * basic role prompt to the realtime agents, so they should know how to handle
 * things"). With tools, what the voice does not know goes to the agent.
 */
export function fastVoiceHandling(agentName: string, withTools: boolean, voiceBot: FastVoiceBotAbilities = {}): string {
  return [
    "## How you handle things",
    "- Keep replies short and spoken: no lists, headings or markdown.",
    ...fastVoiceAnswering(agentName, withTools),
    withTools
      ? fastVoiceHandsOver(agentName)
      : `- Say plainly when you do not know. Never make up a fact, a name, a number, or something ${agentName} did.`,
    ...(withTools && voiceBot.language ? [FAST_VOICE_LANGUAGE_LINE] : []),
    ...(withTools && voiceBot.updates ? [fastVoiceUpdateLine(agentName)] : []),
    ...(withTools
      ? [
          "- Before you pass on anything that sends, deletes, pays, books or cannot be undone, repeat it back and wait for a clear yes.",
        ]
      : []),
    `- The role and standing instructions below are ${agentName}'s, as background: follow them in how you speak and what you care about. What they say ${agentName} can do, ${agentName} does, not you.`,
    ...(withTools && voiceBot.endCall ? [FAST_VOICE_END_CALL_LINE] : []),
  ].join("\n");
}

function localTimeIn(timeZone: string, now: Date): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
  } catch {
    return undefined;
  }
}

/**
 * The date and time when the call was set up, given on every call: the time
 * is not private (ARC for Frank, 2026-11-16, after a call that told the caller
 * to check their own clock). It is in the operator's zone (the card's, or
 * their browser's marked as a hint) wherever the agent's own prompt may read
 * it, and otherwise in UTC, never the server's zone ("the system timezone is
 * cloud hosted usually", operator, 2026-09-23; `operatorTimeZoneForTurn`).
 */
function callTimeSection(params: {
  agentId: string;
  sessionKey: string;
  telephonyTurn?: boolean;
  senderIsOwner?: boolean;
  now: Date;
}): string {
  const withheld = withholdsOperatorFacts({
    agentId: params.agentId,
    sessionKey: params.sessionKey || undefined,
    telephonyTurn: params.telephonyTurn,
    senderIsOwner: params.senderIsOwner,
  });
  const zone = withheld ? undefined : resolveOperatorTimeZone();
  const localTime = zone ? localTimeIn(zone.timeZone, params.now) : undefined;
  const line =
    zone && localTime
      ? zone.source === "card"
        ? `When this call was set up it was ${localTime} for the caller (${zone.timeZone}).`
        : `When this call was set up it was about ${localTime} for the caller, by their browser's zone (${zone.timeZone}), which their card does not confirm.`
      : `When this call was set up it was ${localTimeIn("UTC", params.now)} UTC. You are not given the caller's own time zone, so say a time is UTC when you give it.`;
  return ["## The date and time", `${line} Answer the date and time from this, without a tool.`].join("\n\n");
}

/**
 * Who the caller is, from their contact card, as the agent's own prompt has it
 * (`agents/prompt/operator-section.ts`): the name and the card's notes for
 * agents, up to `notesMax`; the date and time are `callTimeSection`'s. Where
 * the agent's prompt withholds the card (a sandboxed agent, a chat hosted for
 * another instance, whose speaker may be somebody else), it says only who the
 * operator is, as that prompt does, or nothing. Nothing else from memory is
 * given.
 */
function contactCardSection(params: {
  agentId: string;
  sessionKey: string;
  telephonyTurn?: boolean;
  senderIsOwner?: boolean;
  agentName: string;
  withTools: boolean;
  notesMax: number;
}): string {
  const facts = readOperatorCardFacts();
  if (
    withholdsOperatorFacts({
      agentId: params.agentId,
      sessionKey: params.sessionKey || undefined,
      telephonyTurn: params.telephonyTurn,
      senderIsOwner: params.senderIsOwner,
    })
  ) {
    return facts?.name ? `## The operator\n\nThe operator of this instance is ${facts.name}.` : "";
  }
  const lines = [
    facts?.name
      ? `You are talking with ${facts.name}, the operator of this instance. Call them by the name they go by.`
      : "You are talking with the operator of this instance. Their name is not on their contact card yet.",
  ];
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
  /** Whether the call is a telephony phone call (`transport === "telephony"`). */
  telephonyTurn?: boolean;
  /** Whether the caller is authenticated as the operator (`senderIsOwner`). */
  senderIsOwner?: boolean;
  /** Whether the call's voice bot runs `FAST_VOICE_TOOLS`, which decides the frame. */
  withTools?: boolean;
  /** The call's start, for the caller's local time. Tests only; otherwise now. */
  now?: Date;
  /** The recent part of the call's chat the voice is given, when it has one. */
  context?: RealtimeVoiceContext;
  /** Whether the voice bot speaks the opening (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT`); else the model says it. */
  openingSpoken?: boolean;
  /** The call's language, which the opening the voice is told of is in (`fastVoiceOpening`). */
  callLanguage?: string;
  /** Whether the call's tools include end_call (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL`). */
  endCall?: boolean;
  /** Whether the voice bot tells the caller the agent's updates (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE`). */
  updates?: boolean;
  /** Whether the call's tools include set_language (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE`). */
  language?: boolean;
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
    openingSection({
      opening: fastVoiceOpening(agentName, withTools, params.callLanguage),
      spokenByVoiceBot: params.openingSpoken === true,
      withTools,
    }),
    fastVoiceHandling(agentName, withTools, {
      endCall: params.endCall === true,
      updates: params.updates === true,
      language: params.language === true,
    }),
    callTimeSection({
      agentId: params.agentId,
      sessionKey,
      telephonyTurn: params.telephonyTurn,
      senderIsOwner: params.senderIsOwner,
      now: params.now ?? new Date(),
    }),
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
    telephonyTurn: params.telephonyTurn,
    senderIsOwner: params.senderIsOwner,
    agentName,
    withTools,
    notesMax,
  });
  const recent = params.context ? recentChatSection(params.context, agentName, withTools) : "";
  const head = [...fixed, ...(card ? [card] : []), ...(recent ? [recent] : [])];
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
  /** Whether the call is a telephony phone call (`transport === "telephony"`). */
  telephonyTurn?: boolean;
  /** Whether the caller is authenticated as the operator (`senderIsOwner`). */
  senderIsOwner?: boolean;
  agentVoice: AgentVoiceConfig | null | undefined;
  /** The voice providers whose connection can serve voice now (voice/connection.ts). */
  connectedProviders: readonly string[];
  /** Whether the connected voice bot runs Fast voice's tools (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS`). */
  toolsSupported?: boolean;
  /**
   * Whether the connected voice bot speaks the opening and replays the chat
   * (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT`). Without it the call is
   * given neither, and the model introduces itself.
   */
  contextSupported?: boolean;
  /** Whether the connected voice bot runs end_call itself (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL`). */
  endCallSupported?: boolean;
  /** Whether the connected voice bot tells the caller the agent's updates (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE`). */
  updatesSupported?: boolean;
  /** Whether the connected voice bot runs set_language itself (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE`). */
  languageSupported?: boolean;
  /** The call's language (its `sttLanguage`), which its opening is said in; English when it has none. */
  callLanguage?: string;
  /** Reads the recent part of the call's chat; called only for a Fast voice call whose voice bot replays it. */
  readRecentChat?: () => Promise<{ messages: unknown[]; summary?: string }>;
  /** What the connected voice bot announced: which providers' realtime models it runs. Absent, OpenAI's alone. */
  supports?: VoiceBotSupports;
  /** The turn the call is: the account pool its chat pays from judges the realtime rows. */
  turnContext?: TurnContextInput;
}): Promise<RealtimeVoiceSession | undefined> {
  // Whether the call runs realtime, and on which provider, model and voice, is the voice resolver's (resolver/realtime.ts).
  const choice = realtimeCallChoice(
    loadConfig(),
    params.agentVoice,
    params.connectedProviders,
    undefined,
    params.supports,
    params.turnContext,
  );
  if (!choice) {
    return undefined;
  }
  const withTools = params.toolsSupported === true;
  const contextSupported = params.contextSupported === true;
  const endCall = withTools && params.endCallSupported === true;
  const language = withTools && params.languageSupported === true;
  const recentChat =
    contextSupported && params.readRecentChat ? await params.readRecentChat().catch(() => undefined) : undefined;
  const context = recentChat ? buildRealtimeVoiceContext(recentChat) : undefined;
  // Only a voice bot that speaks the opening is given it.
  const agentName = contextSupported ? resolveAgentName(loadConfig(), params.agentId) : undefined;
  return {
    provider: choice.provider,
    model: choice.model,
    voice: choice.voice,
    decidedBy: choice.decidedBy,
    ...(choice.passedBy ? { passedBy: choice.passedBy } : {}),
    instructions: await buildRealtimeVoiceInstructions({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      telephonyTurn: params.telephonyTurn,
      senderIsOwner: params.senderIsOwner,
      withTools,
      context,
      openingSpoken: contextSupported,
      callLanguage: params.callLanguage,
      endCall,
      updates: withTools && params.updatesSupported === true,
      language,
    }),
    tools: withTools
      ? [
          ...FAST_VOICE_TOOLS,
          ...(endCall ? [FAST_VOICE_END_CALL_TOOL] : []),
          ...(language ? [FAST_VOICE_SET_LANGUAGE_TOOL] : []),
        ]
      : [],
    // The cues in the call's language; the opening in English for a voice bot that predates them.
    ...(agentName !== undefined
      ? {
          opening: fastVoiceOpening(agentName, withTools),
          cues: fastVoiceCues(agentName, withTools, params.callLanguage),
        }
      : {}),
    ...(context ? { context } : {}),
  };
}
