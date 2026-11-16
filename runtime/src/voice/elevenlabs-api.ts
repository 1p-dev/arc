/**
 * ElevenLabs reads the voice tools make besides speech itself, and how they
 * read a failed ElevenLabs response.
 *
 * Every ElevenLabs error body is `{ detail: { type, code, message, status,
 * request_id, param } }`; `status` is the legacy name for `code`, and older
 * responses carry only it (https://elevenlabs.io/docs/eleven-api/resources/errors).
 * A 403 is not always a key fault: `subscription_required` and
 * `feature_not_available` mean the key works but its plan does not include the
 * request (a 192 kbps MP3, for example, needs the Creator tier), and telling
 * the agent "check the key" there sends the operator after the wrong thing.
 */

/** ElevenLabs' API host; every path below starts with `/v1`, and ElevenLabs' connection's endpoint replaces it. */
export const ELEVENLABS_DEFAULT_BASE_URL = "https://api.elevenlabs.io";
const READ_TIMEOUT_MS = 15_000;

export type ElevenLabsFailure = { status: number; code?: string; message?: string };

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Status, code and message of a failed ElevenLabs response; never throws. */
export async function readElevenLabsFailure(response: Response): Promise<ElevenLabsFailure> {
  const failure: ElevenLabsFailure = { status: response.status };
  try {
    const body = (await response.json()) as { detail?: unknown; message?: unknown };
    const detail =
      body.detail && typeof body.detail === "object" && !Array.isArray(body.detail)
        ? (body.detail as Record<string, unknown>)
        : undefined;
    failure.code = clean(detail?.code) ?? clean(detail?.status);
    failure.message = clean(detail?.message) ?? clean(body.message) ?? clean(body.detail);
  } catch {
    /* non-JSON error body */
  }
  return failure;
}

const PLAN_LIMIT_CODES = new Set(["subscription_required", "feature_not_available"]);

/**
 * The code for a voice the account's plan may not use through the API. Measured
 * on a free account (2026-08 and 2026-10): a Voice Library voice added to the
 * account renders in the web app, and every API render of it answers a 402
 * `{ type: "payment_required", code: "paid_plan_required", message: "Free users
 * cannot use library voices via the API. ..." }`. A 402, but the account has
 * its credits: calling it out of credits sends the operator to top up an
 * account that does not need it.
 */
const PAID_PLAN_VOICE_CODES = new Set(["paid_plan_required"]);

/**
 * The codes that say the account has no credits left: `insufficient_credits`
 * (402, the errors reference), and `quota_exceeded`, the older name the help
 * centre still documents ("You have insufficient quota to complete the
 * request", https://elevenlabs.io/docs/help-center/technical/api-error-code-400-or-401),
 * which came with a 400 or a 401 rather than a 402.
 */
const OUT_OF_CREDITS_CODES = new Set(["insufficient_credits", "quota_exceeded"]);

export type ElevenLabsFailureKind = "plan_limit" | "voice_needs_paid_plan" | "out_of_credits" | "other";

/**
 * What a failed ElevenLabs request (speech, or transcription) means for the
 * operator, read from ElevenLabs' code first. `plan_limit`: the plan on this
 * key does not include the request. `voice_needs_paid_plan`: the plan may not
 * use this voice through the API (a Voice Library voice on the free plan).
 * `out_of_credits`: the account has no credits left for it. A 402 is out of
 * credits only when it names no code, since the errors reference documents no
 * other 402; a 402 naming a code this list does not know is an ordinary
 * failure that keeps ElevenLabs' own words. Anything else is an ordinary
 * failure.
 */
export function classifyElevenLabsFailure(failure: ElevenLabsFailure): ElevenLabsFailureKind {
  const code = failure.code;
  if (code && PLAN_LIMIT_CODES.has(code)) {
    return "plan_limit";
  }
  if (code && PAID_PLAN_VOICE_CODES.has(code)) {
    return "voice_needs_paid_plan";
  }
  if (code ? OUT_OF_CREDITS_CODES.has(code) : failure.status === 402) {
    return "out_of_credits";
  }
  return "other";
}

/**
 * Whether an ElevenLabs plan refuses a voice through the API, from the plan's
 * tier and the voice's category as `GET /v1/voices/{id}` and
 * `GET /v1/user/subscription` read them. Measured on a free account
 * (2026-08 and 2026-10-03): a Voice Library voice reads as category
 * `professional` (or `shared` in the account's voice list) and every API
 * render of it answers 402 `paid_plan_required`, while the account's premade
 * voices render. Only that is known, so only that answers true: a cloned or
 * designed voice, an unknown category or an unknown tier answers false.
 */
export function elevenLabsPlanRefusesVoice(input: { tier?: string; category?: string }): boolean {
  return input.tier === "free" && (input.category === "professional" || input.category === "shared");
}

function baseUrlOf(baseUrl: string | undefined): string {
  return (clean(baseUrl) ?? ELEVENLABS_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

async function getJson(url: string, apiKey: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: "GET",
      headers: { "xi-api-key": apiKey, Accept: "application/json" },
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Timed out while reading from ElevenLabs.", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export type ElevenLabsVoiceDetail = {
  voiceId: string;
  name?: string;
  category?: string;
  /** The languages, accents and models ElevenLabs has verified this voice on. */
  verifiedLanguages: Array<{ language: string; modelId: string; accent?: string; locale?: string }>;
  /** The base models this voice is high quality on. */
  highQualityBaseModelIds: string[];
  /**
   * The voice's stored settings, in audio_say's parameter names: what a render
   * uses for any setting the call leaves unset.
   */
  storedSettings: { stability?: number; similarityBoost?: number; style?: number; speed?: number };
};

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** GET /v1/voices/{voice_id}: which models and accents a voice is verified on. */
export async function readElevenLabsVoice(input: {
  apiKey: string;
  baseUrl?: string;
  voiceId: string;
}): Promise<ElevenLabsVoiceDetail> {
  const response = await getJson(
    `${baseUrlOf(input.baseUrl)}/v1/voices/${encodeURIComponent(input.voiceId)}`,
    input.apiKey,
  );
  if (!response.ok) {
    const failure = await readElevenLabsFailure(response);
    if (failure.status === 404 || failure.code === "voice_not_found") {
      throw new Error(`ElevenLabs has no voice '${input.voiceId}' on this account. Run list_voices for the IDs.`);
    }
    throw new Error(`ElevenLabs could not read voice '${input.voiceId}' (${failure.status}).`);
  }
  const body = (await response.json()) as {
    voice_id?: unknown;
    name?: unknown;
    category?: unknown;
    verified_languages?: unknown;
    high_quality_base_model_ids?: unknown;
    settings?: Record<string, unknown> | null;
  };
  const stored = body.settings ?? {};
  const verified = Array.isArray(body.verified_languages) ? (body.verified_languages as unknown[]) : [];
  return {
    voiceId: clean(body.voice_id) ?? input.voiceId,
    name: clean(body.name),
    category: clean(body.category),
    verifiedLanguages: verified.flatMap((entry) => {
      const row = (entry ?? {}) as Record<string, unknown>;
      const language = clean(row.language);
      const modelId = clean(row.model_id);
      return language && modelId ? [{ language, modelId, accent: clean(row.accent), locale: clean(row.locale) }] : [];
    }),
    highQualityBaseModelIds: Array.isArray(body.high_quality_base_model_ids)
      ? body.high_quality_base_model_ids.flatMap((id) => (clean(id) ? [clean(id) as string] : []))
      : [],
    storedSettings: {
      stability: numberOrUndefined(stored.stability),
      similarityBoost: numberOrUndefined(stored.similarity_boost),
      style: numberOrUndefined(stored.style),
      speed: numberOrUndefined(stored.speed),
    },
  };
}

export type ElevenLabsAccount = {
  tier: string;
  status?: string;
  characterCount: number;
  characterLimit: number;
  charactersLeft: number;
  nextResetAt?: string;
};

export type ElevenLabsAccountRead =
  | { ok: true; account: ElevenLabsAccount }
  | { ok: false; reason: "missing_permission" | "invalid_key" | "failed"; message: string };

/**
 * GET /v1/user/subscription: plan, usage and the next reset. A key may speak
 * without being allowed to read the account; that is an answer, not an error.
 */
export async function readElevenLabsAccount(input: {
  apiKey: string;
  baseUrl?: string;
}): Promise<ElevenLabsAccountRead> {
  const response = await getJson(`${baseUrlOf(input.baseUrl)}/v1/user/subscription`, input.apiKey);
  if (!response.ok) {
    const failure = await readElevenLabsFailure(response);
    if (failure.code === "invalid_api_key") {
      return { ok: false, reason: "invalid_key", message: "ElevenLabs rejected this API key." };
    }
    if (failure.status === 401 || failure.status === 403) {
      return {
        ok: false,
        reason: "missing_permission",
        message:
          "This ElevenLabs key is not allowed to read the account, so plan and usage cannot be shown. Give the key the User read permission (user_read) in ElevenLabs' API key settings, or check usage on the ElevenLabs website.",
      };
    }
    return { ok: false, reason: "failed", message: `ElevenLabs could not report the account (${failure.status}).` };
  }
  const body = (await response.json()) as Record<string, unknown>;
  const count = typeof body.character_count === "number" ? body.character_count : 0;
  const limit = typeof body.character_limit === "number" ? body.character_limit : 0;
  const reset = typeof body.next_character_count_reset_unix === "number" ? body.next_character_count_reset_unix : 0;
  return {
    ok: true,
    account: {
      tier: clean(body.tier) ?? "unknown",
      status: clean(body.status),
      characterCount: count,
      characterLimit: limit,
      charactersLeft: Math.max(0, limit - count),
      nextResetAt: reset > 0 ? new Date(reset * 1000).toISOString() : undefined,
    },
  };
}
