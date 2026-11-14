/**
 * `models list kind=...`: the models this instance uses for each job besides
 * chatting, listed exactly as the admin model pages list them.
 *
 * Every purpose but image generation comes from `models.purposes` over the
 * loopback, the same answer the Image Models, Agent Models, Embedding Models,
 * Voice Models and Decision Models pages read: its rows, the catalogue's
 * default per provider, whether this installation can use each provider (and
 * why not) and the instance's current choice as the runtime will resolve it.
 * So the tool and the pages cannot disagree, and no rule is restated here.
 * Image generation is not a purpose there; its list is built from
 * `models.list` rows that generate images, with the catalogue's
 * image-generation chain naming each provider's default, and whether each
 * provider is usable is the check `image_generate` makes (the provider access
 * seam for an adapter on its connection), not the row's `connected` flag,
 * which is chat's and counts a sign-in.
 *
 * What this module adds from the catalogue in hand: each row's price, its
 * grades where it is a chat row, its announced retirement date, and the voice
 * filters (gender and accent are only what the provider states).
 */

import { ACCOUNT_LEGEND, accountField } from "../../canon/account-kind.js";
import { MODEL_DEFAULT_SETTINGS } from "../../canon/permission-requests.js";
import {
  kindOfPurpose,
  VOICE_GENDERS,
  type KindPrice,
  type VoiceDetail,
  type VoiceGender,
} from "../../catalog/catalogue-format.js";
import {
  curatedCanonicalModelId,
  curatedDispatchModelId,
  curatedImageGenerationChain,
  curatedKindModel,
  curatedModelGrades,
  curatedRowsForProvider,
  type ProjectedGrades,
} from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type {
  ModelPurposesPayload,
  PurposeAnswer,
  PurposeProvider,
  PurposeRow,
  PurposeUnusableReason,
} from "../../gateway/server-methods/model-purposes.js";
import { accountKindServed } from "../model-billing.js";
import { resolveProviderDisplay } from "../providers/provider-display.js";
import {
  compactGradeTokens,
  type GradeBounds,
  gradesField,
  hasGradeBounds,
  matchesGradeBounds,
} from "./model-grades-view.js";
import type { ImageGenerationAccessOf } from "./models-kinds.runtime.js";

/**
 * The purposes `models.purposes` answers, as it names them
 * (gateway/server-methods/model-purposes.ts `MODEL_PURPOSES`). Spelled here so
 * the tool does not load that module's graph; a test pins the two together.
 */
export const PURPOSE_KINDS = [
  "image-description",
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

/** What `models list` can list: chat models (the default), image generation, and every purpose above. */
export const MODEL_LIST_KINDS = ["chat", "image-generation", ...PURPOSE_KINDS] as const;
export type ModelListKind = (typeof MODEL_LIST_KINDS)[number];
type OtherKind = Exclude<ModelListKind, "chat">;

export function isModelListKind(value: unknown): value is ModelListKind {
  return typeof value === "string" && (MODEL_LIST_KINDS as readonly string[]).includes(value);
}

/** The kinds whose rows are chat rows, which carry grades (the others are the catalogue's kind rows). */
const CHAT_ROW_KINDS: ReadonlySet<OtherKind> = new Set([
  "image-generation",
  "image-description",
  "web-search",
  "audio-description",
  "judgement",
]);

/** The kinds whose rows have voices, which the gender and accent filters read. */
const VOICE_KINDS: ReadonlySet<OtherKind> = new Set(["speech", "narration", "realtime-voice"]);

/** Where the instance's choice for each kind lives in the config, as the admin pages write it. */
export const KIND_SETTING: Readonly<Record<OtherKind, string>> = {
  "image-generation": "agents.defaults.imageGenerationModel",
  "image-description": "agents.defaults.imageModel",
  "web-search": "the Web Search lists (routing store)",
  "audio-description": "tools.media.audio.models",
  transcription: "tools.media.audio.models",
  "realtime-transcription": "agents.defaults.voiceModels.realtimeTranscription.<provider>",
  speech: "agents.defaults.voiceModels.speech.<provider>",
  narration: "agents.defaults.voiceModels.narration.<provider>",
  "realtime-voice": "agents.defaults.voiceModels.realtimeVoice.<provider>",
  embedding: "agents.defaults.memorySearch",
  judgement: "the Decision Models lists (routing store)",
};

const UNUSABLE_TEXT: Readonly<Record<PurposeUnusableReason, string>> = {
  "not-connected": "no account for this provider on this instance",
  "switched-off": "the operator switched this provider off on the Providers page",
  unavailable: "the provider's accounts can't be used right now (each is cooling down or unavailable)",
  "needs-api-key": "the provider is connected only by a sign-in, and this use needs an API key on the same provider",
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
};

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

function chatPriceText(cost: ChatCost | undefined): string | undefined {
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

// ── Image generation ────────────────────────────────────────────────────────

function savedRef(value: unknown): string | undefined {
  const raw = typeof value === "string" ? value : (value as { primary?: unknown } | undefined)?.primary;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** The image-generation list, built as the Image Models page builds it. */
export function imageGenerationAnswer(
  catalog: readonly ListedModel[],
  accessOf: ImageGenerationAccessOf = () => undefined,
): PurposeAnswer {
  const defaults = new Map(
    curatedImageGenerationChain().map((ref) => [ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)]),
  );
  const saved = savedRef(loadConfig().agents?.defaults?.imageGenerationModel);
  const savedSlash = saved?.indexOf("/") ?? -1;
  const savedProvider = saved && savedSlash > 0 ? saved.slice(0, savedSlash) : undefined;
  const savedId = saved && savedSlash > 0 ? saved.slice(savedSlash + 1) : undefined;
  const groups = new Map<string, PurposeProvider>();
  for (const model of catalog) {
    if (model.capabilities?.image !== "native") {
      continue;
    }
    let group = groups.get(model.provider);
    if (!group) {
      const fallback = defaults.get(model.provider);
      const accountKind = accountKindServed(model.provider);
      // A provider with no image adapter keeps the row's flag: image_generate cannot call it either way.
      const access = accessOf(model.provider) ?? (model.connected === true ? { ok: true as const } : undefined);
      group = {
        provider: model.provider,
        rows: [],
        ...(fallback ? { default: fallback } : {}),
        usable: access?.ok === true,
        ...(access?.ok === true ? {} : { reason: access?.reason ?? ("not-connected" as const) }),
        ...(accountKind ? { accountKind } : {}),
      };
      groups.set(model.provider, group);
    }
    group.rows.push({
      id: model.id,
      name: model.name ?? model.id,
      ...(model.tagline ? { tagline: model.tagline } : {}),
    });
  }
  const providers = [...groups.values()].map((group) => {
    if (group.provider !== savedProvider || !savedId) {
      return group;
    }
    // As models.purposes reads a saved id: its row when it names one, its successor's when the catalogue moved it.
    const ids = new Set(group.rows.map((row) => row.id));
    const canonical = curatedCanonicalModelId(group.provider, savedId);
    const sent = curatedDispatchModelId(group.provider, savedId);
    const current = ids.has(canonical)
      ? { saved: savedId, row: canonical, status: "current" as const }
      : ids.has(sent)
        ? { saved: savedId, row: sent, status: "replaced" as const }
        : { saved: savedId, status: "not-offered" as const };
    return { ...group, current };
  });
  return { providers };
}

let modelsKindsRuntime: Promise<typeof import("./models-kinds.runtime.js")> | undefined;

/** The image-generation check, or none (each row's flag then stands) when the image adapters cannot be read. */
async function loadImageGenerationAccess(): Promise<ImageGenerationAccessOf> {
  try {
    modelsKindsRuntime ??= import("./models-kinds.runtime.js").catch((err: unknown) => {
      modelsKindsRuntime = undefined;
      throw err;
    });
    const access = (await modelsKindsRuntime).imageGenerationAccessFor(loadConfig());
    return (provider) => {
      try {
        return access(provider);
      } catch {
        return undefined;
      }
    };
  } catch {
    return () => undefined;
  }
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
  ACCOUNT_LEGEND;

/** `models list` for any kind but chat. */
export async function executeListKind(params: KindListParams, fetchCatalog: () => Promise<ListedModel[]>) {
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

  const answer: PurposeAnswer | undefined =
    kind === "image-generation"
      ? imageGenerationAnswer(await fetchCatalog(), await loadImageGenerationAccess())
      : (await withLoopbackGateway((client) => client.request<ModelPurposesPayload>("models.purposes", {})))
          ?.purposes?.[kind];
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
      const facts = rowFacts(kind, entry.provider, row);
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
    notes.push(
      `The setting (${KIND_SETTING[kind]}) holds something this list cannot show as one pick (a hand-made list or a local model), and the runtime uses that.`,
    );
  }
  if (kind === "web-search") {
    notes.push(
      `configured = the first search provider the operator placed in the routable list; active = the one that answers first${answer.active ? ` (${answer.active})` : ""}. A provider that runs no model lists none.`,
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
    // Decision models and web search choose by two lists: the order a call picks in, and what is kept out of it.
    ...(answer.lists
      ? {
          routable: answer.lists.routable.map((row) => (row.usable ? row.key : `${row.key} (cannot serve now)`)),
          notRoutable: answer.lists.notRoutable.map((row) => row.key),
        }
      : {}),
    ...(params.format === "compact" && providers.length > 0 ? { legend: KIND_LEGEND } : {}),
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  });
}
