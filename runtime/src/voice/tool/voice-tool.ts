/**
 * `voice`: the one tool an agent uses for voice (voice-routing plan, section
 * 04; Frank, 2026-11-16). It reads what an agent uses for each voice function
 * and why (`explain`, the voice resolver's answer), the voice lists (`list`) and
 * a provider's voices (`voices`), runs a function once for real (`test`),
 * changes the lists (`order`, `set`) and an agent's own voice (`set_voice`,
 * `clear_voice`), and reads an ElevenLabs account (`account`).
 *
 * One writer: `order` and `set` run the `models` tool's own `reorder`, `block`
 * and `set`, so the rules for who may change the whole instance live there;
 * `voices`, `set_voice`, `clear_voice` and `account` run `voice_setup`'s code,
 * where an agent changes its own voice and the main agent any agent's.
 */

import { resolveSessionAgentIds } from "../../agents/agent-scope.js";
import { executeListKind, LIVE_CALLS_RETIRED, purposesCaller } from "../../agents/tools/models-kinds.js";
import { createModelsTool } from "../../agents/tools/models.js";
import { REALTIME_PROVIDER_CAPABILITY } from "../../canon/voice-speech-models.js";
import { loadConfig } from "../../config/config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { type AgentVoiceConfig, setAgentVoiceConfig } from "../config.js";
import { VOICE_FUNCTIONS, type VoiceFunction } from "../resolver/answer.js";
import { explainAgentVoice } from "../resolver/explain.js";
import { refuseOtherAgentsVoice, runVoiceSetupAction, type VoiceCaller } from "../setup-tool.js";
import { explainView } from "./explain-view.js";
import { testCall, testSpokenReply, testTranscription } from "./voice-test.js";

const ACTIONS = ["explain", "list", "voices", "test", "order", "set", "set_voice", "clear_voice", "account"] as const;
type VoiceAction = (typeof ACTIONS)[number];

/** The voice lists by the names the tool takes, and the `models` kinds they are. */
const LISTS = {
  speech: "spoken-replies",
  transcription: "transcription",
  "live-calls": "live-voice",
  // A call's own lists (voice routing phase 3): what a realtime call runs on, and what a chained call listens with.
  realtime: "realtime",
  "calls-listening": "call-listening",
} as const;
type VoiceList = keyof typeof LISTS;
const LIST_KINDS = {
  speech: "speech",
  transcription: "transcription",
  "live-calls": "live-voice",
  realtime: "realtime",
  "calls-listening": "call-listening",
} as const;
/** The lists `order` moves rows of: all but Transcription, which is ordered on its page. */
const ORDERED_LISTS: readonly VoiceList[] = ["speech", "live-calls", "realtime", "calls-listening"];

/** `set`'s jobs, and the `models` setting each writes for one provider. */
const JOBS = {
  speech: "speech",
  narration: "narration",
  "calls-listening": "realtime-transcription",
  // The Realtime list's pick, for a call whose call mode is realtime (once "fast-voice", still taken: JOB_ALIASES).
  realtime: "realtime-voice",
} as const;
type VoiceJob = keyof typeof JOBS;
/** Job names the tool took before, read as today's. */
const JOB_ALIASES: Readonly<Record<string, VoiceJob>> = { "fast-voice": "realtime" };

/** An agent's own settings `clear_voice` can clear one at a time, by the field each is stored in. */
const OWN_SETTINGS: Readonly<Record<string, ReadonlyArray<keyof AgentVoiceConfig>>> = {
  speed: ["ttsSpeed"],
  instructions: ["ttsInstructions"],
  language: ["sttLanguage"],
  narration: ["narrationModel", "narrationStability"],
  "speech-model": ["ttsModel"],
  "listens-with": ["sttProvider", "sttModel"],
  // The installation's call mode decides again; an older file's Fast voice switch goes with it.
  "call-mode": ["callMode", "realtimeMode"],
  // Realtime with is Default again: its realtime calls run on the Realtime list (or its own voice's provider).
  "realtime-with": ["realtimeProvider", "realtimeVoice"],
};

function text(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
function fail(code: string, message: string) {
  return text({ error: code, message });
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const VoiceInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description:
        "explain (first for every voice question): what an agent uses for each voice function and which level decided, with the call that changes it | list: a voice list's rows in order | voices: a provider's voices, or one voice's details | test: run a function once for real | order: move rows of Speech or Live calls, or one row below the line | set: a provider's model for a job | set_voice: an agent's own voice and settings | clear_voice: no voice of its own (follows the lists), or clear one setting | account: the ElevenLabs plan and characters left",
    },
    agent: { type: "string", description: "The agent, by id. Absent: you." },
    function: {
      type: "string",
      enum: [...VOICE_FUNCTIONS],
      description: "explain: one function only (absent: all). test: spoken-reply (default), transcription or call.",
    },
    list: {
      type: "string",
      enum: Object.keys(LISTS),
      description:
        "list, order: speech (Speech: spoken replies, and a chained call's speaking), transcription (Transcription: voice notes and files, list only), calls-listening (Listening on calls: what a chained call listens with), realtime (Realtime: the speech-to-speech models a realtime call runs on) or live-calls (Live calls, list only: its order decides no call now, its switches still hold for calls).",
    },
    order: {
      type: "array",
      items: { type: "string" },
      description:
        "order: the rows to put first, by key as list gives them (provider ids on Speech, provider/model on Realtime and Listening on calls).",
    },
    below: { type: "string", description: "order: one row to move below the line (used only when picked)." },
    job: {
      type: "string",
      // The old job names too, so a call that names one passes the schema and reaches its alias.
      enum: [...Object.keys(JOBS), ...Object.keys(JOB_ALIASES)],
      description: "set: the job a provider's model is for.",
    },
    provider: { type: "string", description: "voices, set_voice: the provider. set: the provider whose pick it is." },
    model: { type: "string", description: "set: provider/model, as list gives it." },
    reason: { type: "string", description: "set: one sentence for the operator's card when the change asks." },
    voiceId: { type: "string", description: "set_voice: the voice. voices: one voice to read." },
    voiceName: { type: "string" },
    speechModel: {
      type: "string",
      description: "set_voice: the agent's own speech model. Absent: the Speech row's pick, then the catalogue's.",
    },
    narrationModel: { type: "string", description: "set_voice: the model audio_say narrates with." },
    narrationStability: { type: "number", description: "set_voice: ElevenLabs stability for narration, 0 to 1." },
    speed: { type: "number", description: "set_voice: speaking speed, 0.7 to 1.2." },
    instructions: { type: "string", description: "set_voice: a style instruction for the voice." },
    callMode: {
      type: "string",
      enum: ["chained", "realtime"],
      description:
        "set_voice: the agent's call mode: realtime (a speech-to-speech model of the Realtime list hears, thinks and speaks; When you call it on Admin > Voice) or chained (it listens, thinks with its own model and speaks). clear_voice with setting call-mode returns it to the installation's.",
    },
    realtimeProvider: {
      type: "string",
      enum: Object.keys(REALTIME_PROVIDER_CAPABILITY),
      description:
        "set_voice: Realtime with, the provider the agent's realtime calls run on (Voice on fast calls on Admin > Voice), outranking its own voice's provider and the Realtime list. One with no row that can serve now leaves its calls to Default, and explain says why. clear_voice with setting realtime-with returns it to Default.",
    },
    realtimeVoice: {
      type: "string",
      description:
        "set_voice: the voice on realtimeProvider's realtime model (voices with that provider lists them). Absent: its own voice there when the model speaks it, else the provider's default.",
    },
    setting: {
      type: "string",
      enum: Object.keys(OWN_SETTINGS),
      description: "clear_voice: clear this one setting instead of the voice.",
    },
    text: { type: "string", description: "test: what to say (a short default otherwise)." },
  },
} as const;

/**
 * The `voice` tool for one session. `sessionKey` names the caller: its own agent is the default `agent`, and the
 * rules for changes (its own voice, the main agent's instance changes) are read from it.
 */
export function createVoiceTool(ctx: NonNullable<Parameters<typeof createModelsTool>[0]> & { agentId?: string } = {}) {
  const sessionKey = ctx.sessionKey?.trim() || "";
  const caller: VoiceCaller = { sessionKey, ...(ctx.agentId ? { agentId: ctx.agentId } : {}) };
  // The caller's own agent: its session's, else the one the tool was registered for.
  const callerAgent = () =>
    sessionKey || !ctx.agentId
      ? resolveSessionAgentIds({ config: loadConfig(), sessionKey }).sessionAgentId
      : normalizeAgentId(ctx.agentId);
  // The models tool with this session's own facts, so a card it raises is raised from the operator's own chat.
  const models = () => createModelsTool(ctx);
  return {
    name: "voice",
    label: "Voice",
    description:
      "Everything about voice in one tool: what an agent speaks, listens and calls with and why (explain, the first call for any voice question), the voice lists on Admin > Voice > Services (list, order, set), a provider's voices (voices), a test that runs a spoken reply, a transcription or a call check for real (test), and an agent's own voice (set_voice, clear_voice). An agent's own voice outranks the lists: to change how an agent sounds, change the agent, not a list. Reads are open; an agent changes its own voice and the main agent any agent's; order and set change the whole instance under the models tool's rules. Voice runs on each provider's account on the Accounts page; this tool takes no key.",
    parameters: VoiceInput,
    async execute(id: string, params: Record<string, unknown>) {
      const action = params.action as VoiceAction;
      const agentId = str(params.agent) ?? callerAgent();
      switch (action) {
        case "explain": {
          const only = str(params.function) as VoiceFunction | undefined;
          if (only && !VOICE_FUNCTIONS.includes(only)) {
            return fail("invalid_function", `function is one of ${VOICE_FUNCTIONS.join(", ")}.`);
          }
          return text({ status: "ok", ...explainView(explainAgentVoice(agentId), only) });
        }
        case "list": {
          const list = str(params.list) as VoiceList | undefined;
          if (!list || !Object.hasOwn(LISTS, list)) {
            return fail("invalid_list", `list is one of ${Object.keys(LISTS).join(", ")}.`);
          }
          return text(
            await executeListKind({
              kind: LIST_KINDS[list],
              format: "compact",
              gradeBounds: {},
              caller: purposesCaller(sessionKey, ctx.operatorDeviceTurn?.runId ?? undefined),
            }),
          );
        }
        case "voices":
          return runVoiceSetupAction(str(params.voiceId) ? "get_voice" : "list_voices", {
            provider: str(params.provider),
            agentId,
            ttsVoiceId: str(params.voiceId),
          });
        case "account":
          return runVoiceSetupAction("get_account", { agentId, provider: str(params.provider) });
        case "test": {
          const fn = str(params.function) ?? "spoken-reply";
          const said = str(params.text);
          if (fn === "call") {
            return text(await testCall(agentId));
          }
          if (fn === "transcription") {
            return text(await testTranscription(agentId, said));
          }
          if (fn !== "spoken-reply") {
            return fail("invalid_function", "test runs spoken-reply, transcription or call.");
          }
          return text(await testSpokenReply(agentId, said));
        }
        case "order": {
          const list = str(params.list) as VoiceList | undefined;
          // Live calls' order decides no call now; moving a row below the line is a switch, which still holds for calls.
          if (list === "live-calls" && !str(params.below)) {
            return fail("list_retired", LIVE_CALLS_RETIRED);
          }
          if (!list || !ORDERED_LISTS.includes(list)) {
            return fail(
              "invalid_list",
              `order moves rows of ${ORDERED_LISTS.join(", ")} (Transcription is ordered on its page).`,
            );
          }
          const below = str(params.below);
          return models().execute(
            id,
            below
              ? { action: "block", kind: LISTS[list], model: below }
              : { action: "reorder", kind: LISTS[list], order: params.order },
          );
        }
        case "set": {
          const named = str(params.job);
          const job = (named && Object.hasOwn(JOB_ALIASES, named) ? JOB_ALIASES[named] : named) as VoiceJob | undefined;
          if (!job || !Object.hasOwn(JOBS, job)) {
            return fail("invalid_job", `job is one of ${Object.keys(JOBS).join(", ")}.`);
          }
          // A bare model id names the provider's own row: provider/model, as list gives it.
          const model = str(params.model);
          const provider = str(params.provider);
          return models().execute(id, {
            action: "set",
            setting: JOBS[job],
            model: model && provider && !model.includes("/") ? `${provider}/${model}` : model,
            ...(str(params.reason) ? { reason: str(params.reason) } : {}),
          });
        }
        case "set_voice":
          return runVoiceSetupAction(
            "set_voice",
            {
              agentId,
              provider: str(params.provider),
              ttsVoiceId: str(params.voiceId),
              ttsVoiceName: str(params.voiceName),
              ttsModel: str(params.speechModel),
              ttsInstructions: str(params.instructions),
              ttsSpeed: params.speed,
              narrationModel: str(params.narrationModel),
              narrationStability: params.narrationStability,
              ...(str(params.callMode) ? { callMode: str(params.callMode) } : {}),
              ...(str(params.realtimeProvider) ? { realtimeProvider: str(params.realtimeProvider) } : {}),
              ...(str(params.realtimeVoice) ? { realtimeVoice: str(params.realtimeVoice) } : {}),
            },
            caller,
          );
        case "clear_voice": {
          const setting = str(params.setting);
          if (!setting) {
            return runVoiceSetupAction("follow_lists", { agentId }, caller);
          }
          const fields = Object.hasOwn(OWN_SETTINGS, setting) ? OWN_SETTINGS[setting] : undefined;
          if (!fields) {
            return fail("invalid_setting", `setting is one of ${Object.keys(OWN_SETTINGS).join(", ")}.`);
          }
          // The same owner rule as clearing the voice.
          const refused = refuseOtherAgentsVoice(caller, agentId);
          if (refused) {
            return refused;
          }
          try {
            const config = setAgentVoiceConfig(agentId, {}, undefined, { remove: [...fields] });
            return text({ status: "ok", agentId, cleared: setting, config });
          } catch (error) {
            return fail("error", error instanceof Error ? error.message : String(error));
          }
        }
        default:
          return fail("unknown_action", `action is one of ${ACTIONS.join(", ")}.`);
      }
    },
  };
}
