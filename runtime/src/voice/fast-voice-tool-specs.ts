/**
 * Fast voice's tools as the voice bot is given them: names, what each is for,
 * and their arguments as JSON Schema, in no provider's format. Data only, so
 * the session code and the instructions can name them without loading what
 * runs them (`fast-voice-tools.ts`).
 */

/** One tool as the voice bot is given it: a name, what it is for, and its arguments as JSON Schema. */
export type FastVoiceTool = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: "string"; description: string }>;
    required: string[];
  };
};

export const FAST_VOICE_LOOK_UP = "look_up";
export const FAST_VOICE_ASK_AGENT = "ask_agent";
export const FAST_VOICE_END_CALL = "end_call";
export const FAST_VOICE_SET_LANGUAGE = "set_language";

export const FAST_VOICE_TOOLS: readonly FastVoiceTool[] = [
  {
    name: FAST_VOICE_LOOK_UP,
    description:
      "Search the agent's notes for a quick stored fact the caller names, such as a name, a place, a date or a number. Not for anything about the past (an earlier conversation, what was said or done before, or what the agent did): ask_agent answers those. Say a few words first, such as 'one moment', since it takes a second or two. When it finds nothing that answers, say so and offer to ask the agent.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What to look for, as a sentence, with any names or exact words the caller used.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: FAST_VOICE_ASK_AGENT,
    description:
      "Hand a request to the full agent, which has all its tools: it can search thoroughly, read files, write, send messages and run tasks. Use it when the caller wants something done, for anything about the past (an earlier conversation, what was said or done before, or what the agent did), and for anything look_up cannot answer. Word the request completely, as the caller meant it, with every detail they gave. It can take a minute or more: keep talking with the caller while the agent works. When the answer comes back, tell them what it says. Never say the agent has done something before its answer says so.",
    parameters: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description: "The request in full, in the caller's words where they matter, with every detail they gave.",
        },
      },
      required: ["request"],
    },
  },
];

/**
 * Fast Chat's own hang-up (Frank, 2026-11-16: "is it possible to allow the
 * realtime voice agent to hangup?", and "it needs to know it can use it").
 * The voice bot runs it itself, never over the tunnel: it lets the goodbye
 * finish, then ends the call as the red button does. Offered only to a voice
 * bot that announces `VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL`.
 */
export const FAST_VOICE_END_CALL_TOOL: FastVoiceTool = {
  name: FAST_VOICE_END_CALL,
  description:
    'End the call yourself. You can hang up: never tell the caller to press a button. Use it only when the caller clearly says goodbye or asks you to hang up: a thank-you or an "okay" is not a goodbye. Never use it on your own in the middle of the conversation, and while a request is with the agent, only when the caller says goodbye. Say a short goodbye first, then call it. If an answer from ask_agent has not come back yet, tell the caller the agent will reply in the chat, then call it.',
  parameters: { type: "object", properties: {}, required: [] },
};

/**
 * The call's own language switch (a call on mai, 2026-11-17: the caller asked
 * for the call in French and the agent agreed, but the voice went on speaking
 * and transcribing English). The voice bot runs it itself, never over the
 * tunnel: it gives the realtime session new instructions and a new
 * transcription language, never a new voice. Offered only to a voice bot that
 * announces `VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE`.
 */
export const FAST_VOICE_SET_LANGUAGE_TOOL: FastVoiceTool = {
  name: FAST_VOICE_SET_LANGUAGE,
  description:
    "Switch the call to another language: your speech and the transcription of the caller. Use it only once the agent's answer from ask_agent agrees to the caller's request for that language, never on your own. Then speak only in that language.",
  parameters: {
    type: "object",
    properties: {
      language: {
        type: "string",
        description: "The language's two-letter ISO 639-1 code, such as fr for French or de for German.",
      },
    },
    required: ["language"],
  },
};
