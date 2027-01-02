import { hasAccount, servingRows } from "@/components/settings/model-lists/kind-rows";
import { unusableText } from "@/components/settings/model-lists/purposes";
import { liveCallSpeech } from "@/components/settings/model-lists/voice-model-rows";
import type { PurposeAnswer, PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { voiceProviderLabel } from "@/lib/voice-providers";
import type { NoVoiceAccount } from "../agents/agent-voice-words";

/**
 * What each voice service does now and what takes over when it can't, in a sentence. The rows, their order and whether
 * each can serve are the runtime's (`models.purposes`); this only words them. "Takes over" is the next service for a
 * reply, a voice note or dictation, and for a call the one chosen when it starts: a running call never changes service.
 */

export function serviceName(row: Pick<PurposeListRow, "provider" | "label">): string {
  return row.label ?? voiceProviderLabel(row.provider);
}

/** A use's list, and the account pool that has the use switched off, when one has. */
export type ServiceUse = { lists: PurposeLists | undefined; offIn?: string; noAccount?: NoVoiceAccount };

/** The services that can serve a use now, first to last, one row for each: a service's second model is no other service. */
export function servingServices({ lists, offIn }: ServiceUse): PurposeListRow[] {
  if (offIn) return [];
  const seen = new Set<string>();
  return servingRows(lists).filter((row) => {
    if (!hasAccount(row) || seen.has(row.provider)) return false;
    seen.add(row.provider);
    return true;
  });
}

/** Why nothing serves a use, by what is really in the way: the pool, the accounts, the order, or no service at all. */
export function whyNothingServes({ lists, offIn }: ServiceUse): string {
  if (offIn) return `It is switched off for ${offIn}, in Accounts & Pools.`;
  const blocked = new Map<string, string>();
  for (const row of (lists?.routable ?? []).filter(hasAccount)) {
    if (row.usable || blocked.has(row.provider)) continue;
    const why = row.ignored ? "You’ve ignored its model." : row.reason ? unusableText(row.reason) : "It can’t serve right now.";
    blocked.set(row.provider, `${serviceName(row)}: ${why}`);
  }
  if (blocked.size > 0) return [...blocked.values()].join(" ");
  return [...(lists?.notRoutable ?? []), ...(lists?.off ?? [])].some(hasAccount)
    ? "No connected service is used automatically. Press Change to choose one."
    : "Connect a service in Accounts & Pools.";
}

/** "ElevenLabs, OpenAI and Grok (xAI)". */
export function inWords(names: readonly string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What speaks. `callsSpeakOn` is the service a standard call of an agent on the standard voice speaks on, as the voice
 * resolver answers it; undefined when no agent's answer says (every agent has a voice of its own, or calls are fast).
 */
export function speaksSentence(use: ServiceUse, callsSpeakOn: string | undefined): string {
  const [lead, next] = servingServices(use);
  if (!lead) return `Replies are not spoken. ${whyNothingServes(use)}`;
  const does =
    callsSpeakOn === undefined
      ? "Speaks replies."
      : callsSpeakOn === lead.provider
        ? "Speaks replies and calls."
        : `Speaks replies. ${voiceProviderLabel(callsSpeakOn)} speaks calls.`;
  return `${does} ${next ? `If it can’t, ${serviceName(next)} takes over.` : "Nothing takes over if it can’t."}`;
}

export type TextNow = { title: string; help: string; services: PurposeListRow[] };

function takesOver(notes: PurposeListRow | undefined, live: PurposeListRow | undefined): string {
  if (!notes && !live) return "Nothing takes over if it can’t.";
  if (notes && live && notes.provider === live.provider) return `If it can’t, ${serviceName(notes)} takes over.`;
  return `If it can’t, ${notes ? serviceName(notes) : "nothing"} takes voice notes and ${live ? serviceName(live) : "nothing"} takes the rest.`;
}

/** What turns speech into text: voice notes follow one list, dictation and calls another, and the row names both. */
export function textNow(transcription: ServiceUse, listening: ServiceUse): TextNow {
  const [notes, nextNotes] = servingServices(transcription);
  const [live, nextLive] = servingServices(listening);
  if (notes && live) {
    return notes.provider === live.provider
      ? {
          title: serviceName(notes),
          help: `Voice notes, dictation and calls. ${takesOver(nextNotes, nextLive)}`,
          services: [notes],
        }
      : {
          title: `${serviceName(notes)} and ${serviceName(live)}`,
          help: `${serviceName(notes)} turns voice notes into text. ${serviceName(live)} listens to dictation and calls.`,
          services: [notes, live],
        };
  }
  if (notes) {
    return {
      title: serviceName(notes),
      help: `Voice notes, and dictation in short pieces. Nothing can listen on calls now. ${whyNothingServes(listening)}`,
      services: [notes],
    };
  }
  if (live) {
    return {
      title: serviceName(live),
      help: `Dictation and calls. Nothing can turn voice notes into text now. ${whyNothingServes(transcription)}`,
      services: [live],
    };
  }
  const reasons = [...new Set([whyNothingServes(transcription), whyNothingServes(listening)])];
  return {
    title: "Nothing can listen now",
    help: reasons.length === 1 ? reasons[0] : `Voice notes: ${reasons[0]} Dictation and calls: ${reasons[1]}`,
    services: [],
  };
}

/**
 * The live model fast calls run on, and what happens when it can't. `callsOffIn` is the account pool that has Live calls
 * switched off, when one has: every step of a standard call passes that switch too, so no call starts there.
 */
export function fastCallsNow(use: ServiceUse & { callsOffIn?: string }): { title: string; help: string; lead?: PurposeListRow } {
  if (use.callsOffIn) {
    return {
      title: "Fast calls",
      help: `No call can start on ${use.callsOffIn}, fast or standard. Live calls are switched off for it, in Accounts & Pools.`,
    };
  }
  const [lead, next] = use.offIn ? [] : servingRows(use.lists).filter(hasAccount);
  if (!lead) {
    const why = use.noAccount === "unconnected" ? "is connected" : "can be used right now";
    const start = use.noAccount
      ? `No call can start, fast or standard: no voice account ${why}.`
      : "No live model can serve now, so every call is a standard one.";
    return {
      title: "Fast calls",
      help: `${start} ${whyNothingServes(use)}`,
    };
  }
  return {
    title: `Fast calls run on ${serviceName(lead)}`,
    help: `${lead.name}. If it can’t, ${next ? `${next.name} on ${serviceName(next)} takes over` : "the call is a standard one"}.`,
    lead,
  };
}

/** The services a call may use, whether by itself or only when an agent's own voice is there. */
export function allowedOnCalls(lists: PurposeLists | undefined, noAccount?: NoVoiceAccount): string {
  const names = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])].filter(hasAccount).map(serviceName);
  if (names.length > 0) return `${inWords([...new Set(names)])}.`;
  return noAccount === "unconnected" ? "No voice account is connected." : "No service is allowed on calls.";
}

/** What a speech service is used for, on its row. */
export function speechUse(row: PurposeListRow): string | undefined {
  if (!row.uses?.length) return undefined;
  return row.uses.includes("calls-speaking") ? "Replies and calls" : "Replies only";
}

/** What a service's saved model turned into, when it is no longer simply the one in use. */
export function savedModelNote(answer: PurposeAnswer | undefined, provider: string): string | undefined {
  const entry = answer?.providers.find((candidate) => candidate.provider === provider);
  const current = entry?.current;
  if (!entry || !current || current.status === "current") return undefined;
  const now = entry.rows.find((row) => row.id === current.row)?.name;
  return current.status === "replaced"
    ? `The saved ${current.saved} was replaced by ${now ?? current.row ?? "a newer model"}.`
    : `The saved ${current.saved} is no longer offered for this, so ${now ?? "the default"} is used.`;
}

/** When a call can't stream a service's voice model: what its calls speak with instead. */
export function callModelNote(answer: PurposeAnswer | undefined, provider: string): string | undefined {
  const entry = answer?.providers.find((candidate) => candidate.provider === provider);
  if (!entry || entry.rows.length === 0 || entry.reason === "not-connected") return undefined;
  const { row, replaced } = liveCallSpeech(entry);
  if (!replaced) return undefined;
  return row
    ? `Calls can’t use ${replaced.name}, so they speak with ${row.name}.`
    : `Calls can’t use ${replaced.name}, and it has no other model for them, so its calls can’t speak.`;
}
