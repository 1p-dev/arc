import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { readCarriedToolCall } from "../../canon/tools-load-call.js";
import { isPlayerOneCompactionSafeSeamPause } from "../compaction-scheduler.js";
import { classifyFailoverReason, isLikelyContextOverflowError } from "../pi-embedded-helpers/errors.js";
import {
  loadPlayedSound,
  MAX_SOUND_BYTES,
  MAX_SOUND_SECONDS,
  playedSoundOf,
  resolveSoundReach,
  SOUND_NOT_ATTACHED_LINE,
  soundFits,
  type PlayedSound,
} from "../played-sound.js";
import { buildStreamErrorAssistantMessage } from "../stream-message-shared.js";
import { isModelSwitchSeamPause } from "./run/model-switch-seam.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

/**
 * Attaches the sound the read tool opened (`played-sound.ts`) to a request, as the request leaves.
 *
 * A request with no such read, or to a model that can't hear, goes through untouched. The rest is about a chat
 * never getting stuck on a sound and keeping its prompt cache: a request carries at most five minutes and 32 MB,
 * newest first; once past that limit, older reads leave together down to about half and are remembered so later
 * reads keep the prefix unchanged, and a request that fails with sound attached goes again without it. Whenever a
 * sound is left out, its line tells the agent so.
 */

const ATTACHED_LINE = "[The sound follows.]";
const OVER_LIMIT_LINE =
  "[Not attached: this request already carries as much newer sound as it can. You are not hearing this file. Read it again to hear it.]";
const FILE_CHANGED_LINE =
  "[Not attached: the file has changed or gone since it was read. You are not hearing it. Read it again to hear it.]";
const FAILED_HEARD_LINE =
  "[Not attached to this request: a request with sound in it failed, so its sounds were left out. You are not hearing this file now. An earlier request that was answered did carry it. Read it again to hear it.]";
const FAILED_UNKNOWN_LINE =
  "[Not attached to this request: a request with sound in it failed, so its sounds were left out. You are not hearing this file now, and it isn't known whether an earlier answered request carried it. You can read it again once; if that fails too, don't try again and say that you can't hear it.]";

/** When a chat passes the sound limit, older reads leave together down to half so later reads keep the cache. */
const TRIM_SOUND_SECONDS = MAX_SOUND_SECONDS / 2;
const TRIM_SOUND_BYTES = MAX_SOUND_BYTES / 2;

type SoundRead = { toolCallId: string; text: string; sound: PlayedSound; latest: boolean };
type PlannedRead = { text: string; line: string; audioUrl?: string };
type SoundPlan = { byCallId: Map<string, PlannedRead[]>; attached: string[]; evicted: string[] };

type SessionSoundState = {
  /** Reads whose sound is left out for good after a failed request. Reading the file again is a new read. */
  dropped: Set<string>;
  /** Reads dropped when the chat reached the sound limit, remembered so they stay out and keep the prefix steady. */
  evicted: Set<string>;
  /** Reads carried in an earlier request that came to a normal end. */
  heard: Set<string>;
  /** Reads in the last request, when it failed in a way that may not be the sound's fault. Cleared by an answer. */
  suspected: Set<string>;
};

const MAX_TRACKED_SESSIONS = 500;
const stateBySession = new Map<string, SessionSoundState>();

function sessionSoundState(sessionId: string): SessionSoundState {
  const state = stateBySession.get(sessionId) ?? {
    dropped: new Set(),
    evicted: new Set(),
    heard: new Set(),
    suspected: new Set(),
  };
  stateBySession.delete(sessionId);
  stateBySession.set(sessionId, state);
  if (stateBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = stateBySession.keys().next().value;
    if (oldest !== undefined) {
      stateBySession.delete(oldest);
    }
  }
  return state;
}

export function resetPlayedSoundFailuresForTest(): void {
  stateBySession.clear();
}

function soundFitsTrimTarget(carried: { seconds: number; bytes: number }, sound: PlayedSound): boolean {
  return carried.seconds + sound.seconds <= TRIM_SOUND_SECONDS && carried.bytes + sound.bytes <= TRIM_SOUND_BYTES;
}

/** The call id as pi-ai writes it on the wire, for either side of the match. */
function wireCallId(toolCallId: string): string {
  return (toolCallId.split("|")[0] ?? "")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64)
    .replace(/_+$/, "");
}

/**
 * The sound reads in a request, newest first. Most agents don't hold the read tool until they first use it, and that
 * first read runs inside the `tools_load` that brought it, so it is recorded under that name.
 */
function soundReads(messages: Parameters<StreamFn>[1]["messages"]): SoundRead[] {
  const reads: SoundRead[] = [];
  const carriedReads = new Set<string>();
  let lastAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") {
      lastAssistantIndex = index;
      break;
    }
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && readCarriedToolCall(block.name, block.arguments)?.name === "read") {
          carriedReads.add(block.id);
        }
      }
      continue;
    }
    if (
      message.role !== "toolResult" ||
      !(message.toolName === "read" || carriedReads.has(message.toolCallId)) ||
      !Array.isArray(message.content)
    ) {
      continue;
    }
    const latest = index > lastAssistantIndex;
    for (const block of message.content) {
      const played = playedSoundOf(block);
      if (played) {
        reads.push({ toolCallId: message.toolCallId, latest, ...played });
      }
    }
  }
  return reads.toReversed();
}

function exceedsSoundLimit(reads: SoundRead[], state: Pick<SessionSoundState, "dropped" | "evicted">): boolean {
  const total = { seconds: 0, bytes: 0 };
  for (const { toolCallId, sound } of reads) {
    if (state.dropped.has(toolCallId) || state.evicted.has(toolCallId)) {
      continue;
    }
    if (!soundFits(total, sound)) {
      return true;
    }
    total.seconds += sound.seconds;
    total.bytes += sound.bytes;
  }
  return false;
}

/** `silent` attaches nothing: a request going again after a refusal carries no older sound in the freed room either. */
async function planSound(
  reads: SoundRead[],
  state: Pick<SessionSoundState, "dropped" | "evicted" | "heard">,
  silent = false,
): Promise<SoundPlan> {
  const plan: SoundPlan = { byCallId: new Map(), attached: [], evicted: [] };
  const overLimit = !silent && exceedsSoundLimit(reads, state);
  const carried = { seconds: 0, bytes: 0 };
  let full = silent;
  for (const { toolCallId, text, sound, latest } of reads) {
    const planned: PlannedRead = {
      text,
      line: state.heard.has(toolCallId) ? FAILED_HEARD_LINE : FAILED_UNKNOWN_LINE,
    };
    if (!state.dropped.has(toolCallId)) {
      if (silent || state.evicted.has(toolCallId)) {
        planned.line = OVER_LIMIT_LINE;
      } else {
        const allowFull = !overLimit || latest || (carried.seconds === 0 && carried.bytes === 0);
        full ||= !(allowFull ? soundFits(carried, sound) : soundFitsTrimTarget(carried, sound));
        const buffer = full ? undefined : await loadPlayedSound(sound);
        if (buffer) {
          carried.seconds += sound.seconds;
          carried.bytes += sound.bytes;
          plan.attached.push(toolCallId);
          planned.line = ATTACHED_LINE;
          planned.audioUrl = `data:${sound.mimeType};base64,${buffer.toString("base64")}`;
        } else if (full) {
          planned.line = OVER_LIMIT_LINE;
          plan.evicted.push(toolCallId);
        } else {
          planned.line = FILE_CHANGED_LINE;
        }
      }
    }
    const callId = wireCallId(toolCallId);
    plan.byCallId.set(callId, [...(plan.byCallId.get(callId) ?? []), planned]);
  }
  return plan;
}

/** Writes the plan into the built request. A read it can't find keeps its stored line, which says "not attached". */
function applySoundPlan(payload: Record<string, unknown>, plan: SoundPlan): void {
  if (!Array.isArray(payload.input)) {
    return;
  }
  for (const item of payload.input as Array<Record<string, unknown> | null>) {
    if (
      !item ||
      (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") ||
      typeof item.call_id !== "string" ||
      typeof item.output !== "string"
    ) {
      continue;
    }
    let text = item.output;
    const audio: Array<{ type: "input_audio"; audio_url: string }> = [];
    for (const read of plan.byCallId.get(wireCallId(item.call_id)) ?? []) {
      if (!text.includes(read.text) || !read.text.includes(SOUND_NOT_ATTACHED_LINE)) {
        continue;
      }
      const line = read.text.replace(SOUND_NOT_ATTACHED_LINE, () => read.line);
      text = text.replace(read.text, () => line);
      if (read.audioUrl) {
        audio.push({ type: "input_audio", audio_url: read.audioUrl });
      }
    }
    item.output = audio.length > 0 ? [{ type: "input_text", text }, ...audio] : text;
  }
}

const SOUND_REFUSAL_RE =
  /audio_too_large|input_audio|\baudio\b[^.]{0,80}\b(?:not supported|unsupported|not (?:available|enabled|allowed)|too (?:large|long)|invalid)|\b(?:unsupported|invalid)\b[^.]{0,60}\baudio\b/i;

/**
 * What a failed request with sound in it says about the sound. "refused" is any refusal that names the sound or
 * leaves the cause open, too large included. "unclear" is a timeout, a server fault, or a bare "no" to the sign-in or
 * the model, which a sound can cause and so can anything else. The rest is the account's limits and billing.
 */
function soundFailure(message: string): "refused" | "unclear" | "unrelated" {
  if (SOUND_REFUSAL_RE.test(message) || isLikelyContextOverflowError(message)) {
    return "refused";
  }
  switch (classifyFailoverReason(message)) {
    case null:
    case "format":
    case "unknown":
      return "refused";
    case "timeout":
    case "overloaded":
    case "auth":
    case "auth_permanent":
    case "model_not_found":
    case "model_unavailable_on_account":
      return "unclear";
    default:
      return "unrelated";
  }
}

/** Fixed failure kind for the drop log: never provider text, a path, sound or a key. */
function soundDropKind(message: string, aborted: boolean) {
  if (aborted) {
    return "aborted" as const;
  }
  if (SOUND_REFUSAL_RE.test(message)) {
    return "refused" as const;
  }
  if (isLikelyContextOverflowError(message)) {
    return "too_long" as const;
  }
  const reason = classifyFailoverReason(message);
  if (reason === null || reason === "unknown") {
    return "not_recognized" as const;
  }
  return reason;
}

export type SoundDropKind = ReturnType<typeof soundDropKind>;

export function wrapStreamFnPlayedSound(
  baseFn: StreamFn,
  opts: {
    sessionId: string;
    authProfileId?: string;
    onDropped?: (event: { model: string; sounds: number; kind: SoundDropKind }) => void;
  },
): StreamFn {
  return (model, context, options) => {
    if (resolveSoundReach(model, opts.authProfileId) !== "played") {
      return baseFn(model, context, options);
    }
    const reads = soundReads(context.messages);
    if (reads.length === 0) {
      return baseFn(model, context, options);
    }

    // The OpenAI WebSocket transport keeps earlier input on the server, where a sound could not be taken back out.
    const callOptions = model.api === "openai-responses" ? { ...options, transport: "sse" as const } : options;
    const state = sessionSoundState(opts.sessionId);
    const output = createAssistantMessageEventStream();

    /** Runs the request. True when it failed before any answer and should go again without its sound. */
    const run = async (plan: SoundPlan): Promise<boolean> => {
      const held: AssistantMessageEvent[] = [];
      const carriesSound = plan.attached.length > 0;
      let answering = !carriesSound;
      const failed = (message: string, aborted: boolean): boolean => {
        // A stop once the answer has begun is the person's, not the sound's.
        if (!carriesSound || (aborted && answering)) {
          return false;
        }
        const verdict = aborted ? "unclear" : soundFailure(message);
        if (verdict === "unrelated") {
          return false;
        }
        const again = plan.attached.some((id) => state.suspected.has(id));
        if ((verdict === "unclear" || answering) && !again) {
          plan.attached.forEach((id) => state.suspected.add(id));
          return false;
        }
        plan.attached.forEach((id) => state.dropped.add(id));
        state.suspected.clear();
        opts.onDropped?.({ model: model.id, sounds: plan.attached.length, kind: soundDropKind(message, aborted) });
        return !aborted && !answering;
      };
      const release = () => {
        for (const event of held.splice(0)) {
          output.push(event);
        }
      };
      try {
        const upstream = await streamWithPayloadPatch(baseFn, model, context, callOptions, (payload) => {
          applySoundPlan(payload, plan);
          plan.evicted.forEach((id) => state.evicted.add(id));
        });
        for await (const event of upstream) {
          if (event.type === "error") {
            if (failed(event.error.errorMessage ?? "", event.reason === "aborted")) {
              return true;
            }
          } else if (event.type === "start" && !answering) {
            held.push(event);
            continue;
          } else {
            answering = true;
            if (event.type === "done" && carriesSound) {
              state.suspected.clear();
              if (event.reason === "stop" || event.reason === "toolUse") {
                plan.attached.forEach((id) => state.heard.add(id));
              }
            }
          }
          release();
          output.push(event);
        }
        release();
        output.end(await upstream.result());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A model switch or a compaction that is due stops the call before anything is sent.
        const paused = isModelSwitchSeamPause(error) || isPlayerOneCompactionSafeSeamPause(error);
        if (!paused && failed(message, options?.signal?.aborted === true)) {
          return true;
        }
        release();
        output.push({
          type: "error",
          reason: options?.signal?.aborted ? "aborted" : "error",
          error: {
            ...buildStreamErrorAssistantMessage({ model, errorMessage: message }),
            ...(options?.signal?.aborted ? { stopReason: "aborted" as const } : {}),
          },
        });
        output.end();
      }
      return false;
    };

    void (async () => {
      if (await run(await planSound(reads, state))) {
        await run(await planSound(reads, state, true));
      }
    })();
    return output;
  };
}
