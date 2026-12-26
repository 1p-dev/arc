/**
 * `models list kind=...`: the models this instance uses for each job besides
 * chatting, listed exactly as the admin model pages list them.
 *
 * Every purpose, image generation included, comes from `models.purposes` over
 * the loopback, the same answer the Image Models, Agent Models, Embedding
 * Models, Voice Models and Decision Models pages read: its rows, the
 * catalogue's default per provider, whether this installation can use each
 * provider (and why not), the instance's current choice as the runtime will
 * resolve it, and, for a kind with two lists, the lists. So the tool and the
 * pages cannot disagree, and no rule is restated here.
 *
 * What this module adds from the catalogue in hand: each row's price, its
 * grades where it is a chat row, its announced retirement date, and the voice
 * filters (gender and accent are only what the provider states).
 */

import { ACCOUNT_LEGEND, accountField } from "../../canon/account-kind.js";
import { MODEL_DEFAULT_SETTINGS } from "../../canon/permission-requests.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import {
  kindOfPurpose,
  VOICE_GENDERS,
  type KindPrice,
  type VoiceDetail,
  type VoiceGender,
} from "../../catalog/catalogue-format.js";
import {
  curatedKindModel,
  curatedModelGrades,
  curatedRowsForProvider,
  type ProjectedGrades,
} from "../../catalog/curated-models.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type { PurposeListRow, PurposeLists } from "../../gateway/server-methods/model-purpose-lists.js";
import type {
  ModelPurposesPayload,
  PurposeAnswer,
  PurposeRow,
  PurposeUnusableReason,
} from "../../gateway/server-methods/model-purposes.js";
import { VOICE_USES } from "../../voice/voice-list-uses.js";
import { resolveProviderDisplay } from "../providers/provider-display.js";
import {
  compactGradeTokens,
  type GradeBounds,
  gradesField,
  hasGradeBounds,
  matchesGradeBounds,
} from "./model-grades-view.js";
import { billingWords, decidingLevelFlag, NEEDS_OK_FLAG, ROW_DECISION_LEGEND } from "./routing-row-words.js";

/**
 * The purposes `models.purposes` answers, as it names them
 * (gateway/server-methods/model-purposes.ts `MODEL_PURPOSES`). Spelled here so
 * the tool does not load that module's graph; a test pins the two together.
 */
export const PURPOSE_KINDS = [
  "image-generation",
  "image-description",
  "video-description",
  "web-search",
  "audio-description",
  "transcription",
  "realtime-transcription",
  "speech",
  "narration",
  "realtime-voice",
  "embedding",
  "judgement",
] as const;

/**
 * What `models list` can list: chat models (the default), every purpose above, image generation included, Reading PDFs
 * (`pdf-reading`), the Live calls list (`live-voice`), whose rows are voice providers rather than models of a purpose,
 * and Realtime, a call's own list (`realtime`), the realtime-voice purpose's models in their order.
 */
export const MODEL_LIST_KINDS = [
  "chat",
  ...PURPOSE_KINDS,
  "pdf-reading",
  "live-voice",
  "realtime",
  "call-listening",
] as const;
export type ModelListKind = (typeof MODEL_LIST_KINDS)[number];
type OtherKind = Exclude<ModelListKind, "chat">;

export function isModelListKind(value: unknown): value is ModelListKind {
  return typeof value === "string" && (MODEL_LIST_KINDS as readonly string[]).includes(value);
}

/** The kinds whose rows are chat rows, which carry grades (the others are the catalogue's kind rows). */
const CHAT_ROW_KINDS: ReadonlySet<OtherKind> = new Set([
  "image-generation",
  "image-description",
  "video-description",
  "pdf-reading",
  "web-search",
  "audio-description",
  "judgement",
]);

/** The kinds whose rows have voices, which the gender and accent filters read. */
const VOICE_KINDS: ReadonlySet<OtherKind> = new Set(["speech", "narration", "realtime-voice"]);

/** Where the instance's choice for each kind lives in the config, as the admin pages write it. */
export const KIND_SETTING: Readonly<Record<OtherKind, string>> = {
  "image-generation": "the Routing & Models page, Other Uses, Images lists (routing store)",
  "image-description": "the Routing & Models page, Other Uses, Vision & PDFs, Images lists (routing store)",
  "video-description": "the Routing & Models page, Other Uses, Vision & PDFs, Video lists (routing store)",
  "pdf-reading": "the Routing & Models page, Other Uses, Vision & PDFs, PDFs lists (routing store)",
  "web-search": "the Routing & Models page, Other Uses, Web Search lists (routing store)",
  "audio-description": "the Voice page, Services, Voice notes lists (routing store)",
  transcription: "the Voice page, Services, Voice notes lists (routing store)",
  "realtime-transcription": "agents.defaults.voiceModels.realtimeTranscription.<provider>",
  speech: "agents.defaults.voiceModels.speech.<provider>",
  narration: "agents.defaults.voiceModels.narration.<provider>",
  "realtime-voice": "agents.defaults.voiceModels.realtimeVoice.<provider>",
  "live-voice": "the Voice page, Services, Services allowed on calls lists (routing store)",
  realtime: "the Voice page, Services, Fast calls lists (routing store)",
  "call-listening": "the Voice page, Services, Dictation and calls lists (routing store)",
  embedding: "the Routing & Models page, Other Uses, Memory search lists (routing store)",
  judgement: "the Routing & Models page, Other Uses, Decisions lists (routing store)",
};

const UNUSABLE_TEXT: Readonly<Record<PurposeUnusableReason, string>> = {
  "not-connected": "no account for this provider on this instance",
  "switched-off": "the operator switched this provider off on the Accounts page",
  unavailable: "the provider's accounts can't be used right now (each is cooling down or unavailable)",
  "needs-api-key": "the provider is connected only by a sign-in, and this use needs an API key on the same provider",
  "not-for-others": "the provider's accounts are not used for other people's work",
  "not-for-unattended": "the provider's accounts are not used for unattended work",
  "only-when-picked":
    "the provider's account for this use can't serve, and its other accounts are used only when picked",
  "not-in-pool": "the provider has no account in this chat's account pool for this use",
};

/** A `models.list` row, as far as the image-generation list reads it. */
export interface ListedModel {
  id: string;
  name?: string;
  provider: string;
  tagline?: string;
  capabilities?: Record<string, string>;
  connected?: boolean;
}

export type KindListParams = {
  kind: OtherKind;
  provider?: string;
  search?: string;
  gender?: string;
  accent?: string;
  format: "compact" | "full";
  gradeBounds: GradeBounds;
  /** Sorting is the chat list's; a kind list refuses it. */
  sortBy?: unknown;
  /** The chat asking: its account pool decides what the list says can serve. */
  caller?: PurposesCaller;
};

/** The chat and run a tool reads `models.purposes` for; from its runner's context, never the model's arguments. */
export type PurposesCaller = { callerSessionKey?: string; callerRunId?: string };

/** The caller's facts as the request carries them: the loopback is a connection of its own, so the run's turn is named. */
export function purposesCaller(sessionKey: string | undefined, runId: string | undefined): PurposesCaller {
  const [session, run] = [sessionKey?.trim(), runId?.trim()];
  return session ? { callerSessionKey: session, ...(run ? { callerRunId: run } : {}) } : {};
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

// ── Prices ──────────────────────────────────────────────────────────────────

const PRICE_LABEL: Readonly<Record<keyof KindPrice, string>> = {
  textInput: "/1M text in",
  textCachedInput: "/1M cached text in",
  textOutput: "/1M text out",
  audioInput: "/1M audio in",
  audioCachedInput: "/1M cached audio in",
  audioOutput: "/1M audio out",
  imageInput: "/1M image in",
  videoInput: "/1M video in",
  perMinute: "/min",
  perHour: "/hour",
  perMillionCharacters: "/1M characters",
  perThousandRequests: "/1K requests",
};

function usd(value: number): string {
  return `$${Number(value.toFixed(4))}`;
}

/** A kind row's price in one line, in the units the provider publishes. */
export function kindPriceText(price: KindPrice | undefined): string | undefined {
  if (!price) {
    return undefined;
  }
  const parts = (Object.keys(PRICE_LABEL) as (keyof KindPrice)[]).flatMap((field) => {
    const value = price[field];
    return typeof value === "number" ? [`${usd(value)}${PRICE_LABEL[field]}`] : [];
  });
  return parts.length > 0 ? parts.join(", ") : undefined;
}

type ChatCost = { input: number; output: number };

/** A chat row's price in one line, per 1M tokens. */
export function chatPriceText(cost: ChatCost | undefined): string | undefined {
  if (!cost) {
    return undefined;
  }
  return cost.input === 0 && cost.output === 0
    ? "no per-token price"
    : `${usd(cost.input)} in, ${usd(cost.output)} out per 1M tokens`;
}

// ── One row ─────────────────────────────────────────────────────────────────

type RowFacts = {
  price?: string;
  /** Both groups, on a chat-model kind's row (the catalogue in hand's, as the chat list reads them). */
  grades?: ProjectedGrades;
  retiresOn?: string;
  voices?: { id: string; gender?: VoiceGender; accent?: string; description?: string }[];
};

/** What the catalogue in hand says about a row that the purposes answer does not carry. */
function rowFacts(kind: OtherKind, provider: string, row: PurposeRow): RowFacts {
  if (CHAT_ROW_KINDS.has(kind)) {
    const chat = curatedRowsForProvider(provider).find((candidate) => candidate.id === row.id);
    const grades = curatedModelGrades(provider, row.id);
    const price = chatPriceText(chat?.cost);
    return {
      ...(price ? { price } : {}),
      ...(grades && (grades.global || grades.provider) ? { grades } : {}),
      ...(chat?.retiresOn ? { retiresOn: chat.retiresOn } : {}),
    };
  }
  const modelKind = kindOfPurpose(kind);
  const kindRow = modelKind ? curatedKindModel(modelKind, provider, row.id) : undefined;
  const price = kindPriceText(kindRow?.price);
  const details: Record<string, VoiceDetail> = row.voiceDetails ?? {};
  return {
    ...(price ? { price } : {}),
    ...(kindRow?.retiresOn ? { retiresOn: kindRow.retiresOn } : {}),
    ...(row.voices
      ? {
          voices: row.voices.map((id) => ({
            id,
            ...(details[id]?.gender ? { gender: details[id].gender } : {}),
            ...(details[id]?.accent ? { accent: details[id].accent } : {}),
            ...(details[id]?.description ? { description: details[id].description } : {}),
          })),
        }
      : {}),
  };
}

type VoiceFilter = { gender?: VoiceGender; accent?: string };

function voiceMatches(voice: NonNullable<RowFacts["voices"]>[number], filter: VoiceFilter): boolean {
  return (
    (filter.gender === undefined || voice.gender === filter.gender) &&
    (filter.accent === undefined || (voice.accent ?? "").toLowerCase().includes(filter.accent))
  );
}

function voiceSummary(voices: NonNullable<RowFacts["voices"]>, filtered: boolean): string {
  if (filtered) {
    const shown = voices.map((voice) => {
      const said = [voice.gender, voice.accent].filter(Boolean).join(", ");
      return said ? `${voice.id} (${said})` : voice.id;
    });
    return `voices: ${shown.join(", ")}`;
  }
  const counts = VOICE_GENDERS.flatMap((gender) => {
    const n = voices.filter((voice) => voice.gender === gender).length;
    return n > 0 ? [`${n} ${gender}`] : [];
  });
  return `${voices.length} voice${voices.length === 1 ? "" : "s"}${counts.length > 0 ? ` (${counts.join(", ")})` : ""}`;
}

function compactRow(
  row: PurposeRow,
  facts: RowFacts,
  flags: { isDefault: boolean; isCurrent: boolean; voicesFiltered: boolean },
): string {
  const parts = [row.name && row.name !== row.id ? `${row.id} (${row.name})` : row.id];
  parts.push(...compactGradeTokens(facts.grades));
  if (facts.price) {
    parts.push(facts.price);
  }
  if (facts.voices) {
    parts.push(voiceSummary(facts.voices, flags.voicesFiltered));
  }
  if (row.instructions) {
    parts.push("takes instructions");
  }
  if (row.realtime) {
    parts.push("streams");
  }
  if (row.dimensions) {
    parts.push(
      `${row.dimensions} dims${row.input && row.input.some((kind) => kind !== "text") ? ` of ${row.input.join("/")}` : ""}`,
    );
  }
  const marks = [flags.isDefault ? "default" : "", flags.isCurrent ? "current" : ""].filter(Boolean);
  if (marks.length > 0) {
    parts.push(marks.join(" "));
  }
  if (facts.retiresOn) {
    parts.push(`retires ${facts.retiresOn}`);
  }
  return parts.join(" · ");
}

function fullRow(row: PurposeRow, facts: RowFacts, flags: { isDefault: boolean; isCurrent: boolean }): object {
  return {
    id: row.id,
    name: row.name,
    ...(row.tagline ? { tagline: row.tagline } : {}),
    ...(facts.price ? { price: facts.price } : {}),
    ...(gradesField(facts.grades) ? { grades: gradesField(facts.grades) } : {}),
    ...(facts.voices ? { voices: facts.voices } : {}),
    ...(row.instructions ? { instructions: true } : {}),
    ...(row.realtime !== undefined ? { realtime: row.realtime } : {}),
    ...(row.dimensions !== undefined ? { dimensions: row.dimensions } : {}),
    ...(row.dimensionOptions ? { dimensionOptions: row.dimensionOptions } : {}),
    ...(row.input ? { input: row.input } : {}),
    ...(facts.retiresOn ? { retiresOn: facts.retiresOn } : {}),
    ...(flags.isDefault ? { default: true } : {}),
    ...(flags.isCurrent ? { current: true } : {}),
  };
}

// ── The list ────────────────────────────────────────────────────────────────

function matchesSearch(row: PurposeRow, needle: string): boolean {
  return `${row.id} ${row.name} ${row.tagline ?? ""} ${row.description ?? ""}`.toLowerCase().includes(needle);
}

const KIND_LEGEND =
  "Row: id (name) · P C S rc and ov re cd ag sp grades (chat-model rows only, as in the chat list) · price · kind " +
  "facts (voices with the genders the provider " +
  "states, streams, dims) · default = the catalogue's default on that provider · current = what this instance uses " +
  "there now · retires = the provider's announced shutdown date. A provider marked usable:false says why. " +
  "`routable` is the kind's order, used automatically, and `notRoutable` what is used only when picked: each row as " +
  "`key · how it bills · the level that decided it`, as the kind's page lists it, and on a voice list " +
  `\`used for\` (${VOICE_USES.join(", ")}). ` +
  ROW_DECISION_LEGEND +
  " " +
  ACCOUNT_LEGEND;

/**
 * A kind's lists in the payload the pages read, by the canon's kind: most kinds are a purpose of the same name,
 * spoken replies are the speech purpose's lists, and live calls have lists of their own. Undefined for a kind with
 * no list yet.
 */
export function kindListsOf(payload: ModelPurposesPayload | undefined, kind: RoutingKind): PurposeLists | undefined {
  if (kind === "live-voice") {
    return payload?.liveVoice?.lists;
  }
  if (kind === "pdf-reading") {
    return payload?.pdfReading?.lists;
  }
  const purpose = kind === "spoken-replies" ? "speech" : (CALL_LIST_PURPOSE[kind as CallListKind] ?? kind);
  return (payload?.purposes as Partial<Record<string, PurposeAnswer>> | undefined)?.[purpose]?.lists;
}

/** A call's own lists (voice routing plan, section 02), each drawn on a voice purpose: its models, in order. */
type CallListKind = "realtime" | "call-listening";
const CALL_LIST_PURPOSE: Readonly<Record<CallListKind, "realtime-voice" | "realtime-transcription">> = {
  realtime: "realtime-voice",
  "call-listening": "realtime-transcription",
};

/** One row of a kind's list as the tool says it: its key, how it bills and the level that decided it. */
function listRowText(row: PurposeListRow): string {
  // A voice list's row ends with what it is used for, as the page's "Used for" line says it.
  const usedFor = row.uses?.length ? `used for ${row.uses.join(", ")}` : undefined;
  const parts = [
    row.key,
    billingWords(row.billing),
    decidingLevelFlag(row.decidedBy),
    row.needsOk ? NEEDS_OK_FLAG : undefined,
    usedFor,
  ].filter(Boolean);
  return `${parts.join(" · ")}${row.usable ? "" : " (cannot serve now)"}`;
}

/**
 * `models list kind=live-voice`: the Live calls list, the providers a call for an agent with no voice of its own
 * starts on. Its rows are providers; the models each listens and speaks with are the realtime-transcription and
 * speech kinds' picks.
 */
function listLiveVoice(payload: ModelPurposesPayload | undefined) {
  const lists = kindListsOf(payload, "live-voice");
  if (!lists) {
    return err("kind_unavailable", "This runtime does not answer the live-voice list.");
  }
  return ok({
    kind: "live-voice",
    setting: KIND_SETTING["live-voice"],
    settable: false,
    routable: lists.routable.map(listRowText),
    notRoutable: lists.notRoutable.map(listRowText),
    ...(lists.off.length > 0 ? { turnedOff: lists.off.map(listRowText) } : {}),
    // Its order decides no call, so its rows are used for nothing by themselves: a row is a call's switches.
    legend: `Row: provider · how it bills · the level that decided it. ${ROW_DECISION_LEGEND}`,
    note: `${LIVE_CALLS_RETIRED} voice(action=explain, agent=<id>) says what an agent's call uses and why.`,
  });
}

/** What the Live calls list is now: its order decides no call, its switches still hold for calls. */
export const LIVE_CALLS_RETIRED =
  "Calls no longer follow this order (voice routing phase 3): a chained call speaks from Speech's order on the rows that serve a call (kind=spoken-replies) and listens from Listening on calls (kind=call-listening); a realtime call runs on Realtime (kind=realtime). A provider turned off, blocked or allowed here is still so for every step of a call.";

/**
 * `models list kind=pdf-reading`: the Reading PDFs lists (`models.purposes` `pdfReading.lists`), the chat models the
 * `pdf` tool reads documents with, in order.
 */
function listPdfReading(
  payload: ModelPurposesPayload | undefined,
  params: Pick<KindListParams, "provider" | "search" | "gradeBounds">,
) {
  const lists = kindListsOf(payload, "pdf-reading");
  if (!lists) {
    return err("kind_unavailable", "This runtime does not answer the pdf-reading list.");
  }
  const providerFilter = params.provider?.trim().toLowerCase();
  const needle = params.search?.trim().toLowerCase();
  const gradeFiltered = hasGradeBounds(params.gradeBounds);
  const matches = (row: PurposeListRow) => {
    if (providerFilter && row.provider.toLowerCase() !== providerFilter) {
      return false;
    }
    if (needle && !`${row.key} ${row.name} ${row.provider}`.toLowerCase().includes(needle)) {
      return false;
    }
    if (
      gradeFiltered &&
      (!row.id || !matchesGradeBounds(curatedModelGrades(row.provider, row.id), params.gradeBounds))
    ) {
      return false;
    }
    return true;
  };
  const routable = lists.routable.filter(matches);
  const notRoutable = lists.notRoutable.filter(matches);
  const off = lists.off.filter(matches);
  const notes: string[] = [];
  if (off.length > 0) {
    notes.push(
      "turnedOff = models the operator turned off for this use on its page: they serve nothing here, picked, named or by themselves, and no call of yours can use or turn them back on; the operator does that under Turned off on the page. Their other uses are not affected.",
    );
  }
  if (
    (providerFilter || needle || gradeFiltered) &&
    routable.length === 0 &&
    notRoutable.length === 0 &&
    off.length === 0
  ) {
    notes.push("Nothing matched.");
  }
  return ok({
    kind: "pdf-reading",
    setting: KIND_SETTING["pdf-reading"],
    settable: (MODEL_DEFAULT_SETTINGS as readonly string[]).includes("pdf-reading"),
    routable: routable.map(listRowText),
    notRoutable: notRoutable.map(listRowText),
    ...(off.length > 0 ? { turnedOff: off.map(listRowText) } : {}),
    legend: `Row: provider/model · how it bills · the level that decided it. ${ROW_DECISION_LEGEND}`,
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  });
}

/** `models list` for any kind but chat. */
export async function executeListKind(params: KindListParams) {
  const { kind } = params;
  const gender = params.gender?.trim().toLowerCase();
  const accent = params.accent?.trim().toLowerCase();
  const voicesFiltered = !!gender || !!accent;
  if (voicesFiltered && !VOICE_KINDS.has(kind)) {
    return err(
      "invalid_filter",
      "gender and accent filter voices, which only the speech, narration and realtime-voice kinds have.",
    );
  }
  if (gender && !(VOICE_GENDERS as readonly string[]).includes(gender)) {
    return err("invalid_filter", `gender is one of ${VOICE_GENDERS.join(", ")}: what the provider states for a voice.`);
  }
  const gradeFiltered = hasGradeBounds(params.gradeBounds);
  if (gradeFiltered && !CHAT_ROW_KINDS.has(kind)) {
    return err(
      "invalid_filter",
      `The grade filters read chat-model grades; ${kind} rows are not chat models and carry none.`,
    );
  }
  if (params.sortBy !== undefined) {
    return err("invalid_filter", "sortBy orders the chat list; a kind list is ordered by provider.");
  }

  const payload = await withLoopbackGateway((client) =>
    client.request<ModelPurposesPayload>("models.purposes", { ...params.caller }),
  );
  if (kind === "live-voice") {
    return listLiveVoice(payload);
  }
  if (kind === "pdf-reading") {
    return listPdfReading(payload, params);
  }
  // A call's own list is its purpose's models, in its order.
  const purposeKind = kind === "realtime" || kind === "call-listening" ? CALL_LIST_PURPOSE[kind] : kind;
  const answer: PurposeAnswer | undefined = payload?.purposes?.[purposeKind];
  if (!answer) {
    return err("kind_unavailable", `This runtime does not answer the ${kind} list.`);
  }

  const providerFilter = params.provider?.trim().toLowerCase();
  const needle = params.search?.trim().toLowerCase();
  const voiceFilter: VoiceFilter = {
    ...(gender ? { gender: gender as VoiceGender } : {}),
    ...(accent ? { accent } : {}),
  };
  const filtering = !!needle || voicesFiltered || gradeFiltered;
  const providers = answer.providers.flatMap((entry) => {
    if (
      providerFilter &&
      entry.provider.toLowerCase() !== providerFilter &&
      entry.settingId?.toLowerCase() !== providerFilter
    ) {
      return [];
    }
    const rows = entry.rows.flatMap((row) => {
      if (needle && !matchesSearch(row, needle)) {
        return [];
      }
      const facts = rowFacts(purposeKind, entry.provider, row);
      if (gradeFiltered && !matchesGradeBounds(facts.grades, params.gradeBounds)) {
        return [];
      }
      if (voicesFiltered) {
        const voices = (facts.voices ?? []).filter((voice) => voiceMatches(voice, voiceFilter));
        if (voices.length === 0) {
          return [];
        }
        facts.voices = voices;
      }
      const flags = { isDefault: row.id === entry.default, isCurrent: row.id === entry.current?.row };
      return [
        params.format === "full" ? fullRow(row, facts, flags) : compactRow(row, facts, { ...flags, voicesFiltered }),
      ];
    });
    if (filtering && rows.length === 0) {
      return [];
    }
    const display = resolveProviderDisplay(entry.provider);
    return [
      {
        provider: entry.provider,
        ...(entry.settingId ? { settingId: entry.settingId } : {}),
        name: entry.label ?? display.name,
        ...accountField(entry.accountKind),
        usable: entry.usable,
        ...(entry.reason ? { reason: entry.reason, why: UNUSABLE_TEXT[entry.reason] } : {}),
        ...(entry.default ? { default: entry.default } : {}),
        ...(entry.current ? { current: entry.current } : {}),
        models: rows,
      },
    ];
  });

  const notes: string[] = [];
  if (answer.custom) {
    notes.push(`The config holds command-line entries for this (tools.media), which run before the list.`);
  }
  if (kind === "web-search") {
    notes.push(
      `configured = the first search provider the operator placed in the routable list; active = the one that answers first${answer.active ? ` (${answer.active})` : ""}. A provider that runs no model lists none.`,
    );
  }
  if (kind === "speech") {
    notes.push(
      "The models here are each provider's pick. The order providers speak in, for spoken replies, narration and audio_say, is the routable list below (the Voice page, Services, What speaks lists, routing store): a provider's id is a row, and the free Microsoft voice is one. A chained call for an agent with no voice of its own speaks on its first row that can serve a call (never the free Microsoft voice). An agent whose own voice names a speech provider does not follow it (voice(action=explain, agent=<id>) says who). The main agent reorders it with voice(action=order, list=speech, order=[...]).",
    );
  }
  if (kind === "embedding") {
    notes.push(
      "The first routable row is the model a new vector index is built on. An index that exists stays on its model and never moves by itself, whatever the order says. While that model is turned off for this use, or ignored, the index is paused: nothing is embedded or searched by meaning on it.",
    );
  }
  if (answer.lists && answer.lists.off.length > 0) {
    notes.push(
      "turnedOff = models the operator turned off for this use on its page: they serve nothing here, picked, named or by themselves, and no call of yours can use or turn them back on; the operator does that under Turned off on the page. Their other uses are not affected.",
    );
  }
  if (providers.length === 0) {
    notes.push(filtering || providerFilter ? "Nothing matched." : `No provider on this runtime does ${kind}.`);
  }
  return ok({
    kind,
    setting: KIND_SETTING[kind],
    // Whether models(action=set) can change it: the defaults the admin pages write.
    settable: (MODEL_DEFAULT_SETTINGS as readonly string[]).includes(kind),
    providers,
    ...(answer.configured ? { configured: answer.configured } : {}),
    ...(answer.active ? { active: answer.active } : {}),
    // A kind with two lists: the order a call picks in, and what is kept out of it; and the rows turned off for it.
    ...(answer.lists
      ? {
          routable: answer.lists.routable.map(listRowText),
          notRoutable: answer.lists.notRoutable.map(listRowText),
          ...(answer.lists.off.length > 0 ? { turnedOff: answer.lists.off.map(listRowText) } : {}),
        }
      : {}),
    ...(params.format === "compact" && providers.length > 0 ? { legend: KIND_LEGEND } : {}),
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  });
}
