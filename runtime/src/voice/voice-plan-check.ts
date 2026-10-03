/**
 * Whether the ElevenLabs account an agent speaks on lets its plan use the
 * agent's voice through the API, read before it matters.
 *
 * A free ElevenLabs plan refuses Voice Library voices through the API
 * (`elevenLabsPlanRefusesVoice`). A render through the REST endpoint says so
 * (402 `paid_plan_required`, which `audio_say` reports), but a live call's
 * streaming socket does not: it closes each reply with no audio and no error,
 * so the call was silent and nobody was told (ai.host.example.com, v0.3.285). So the
 * runtime reads the plan's tier and the voice's category, two reads that cost
 * no characters, and acts on them: a call starts on the house voice instead
 * (a premade voice every plan renders) and logs why, and the Voice pages show
 * the operator what is wrong and what to do.
 *
 * Fail open: a read that fails, times out or finds a tier or category the rule
 * does not know answers "not refused", and the voice is used as before.
 */

import { createHash } from "node:crypto";
import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import { elevenLabsPlanRefusesVoice, readElevenLabsAccount, readElevenLabsVoice } from "./elevenlabs-api.js";

export type VoicePlanVerdict =
  | { refused: false }
  | {
      refused: true;
      provider: "elevenlabs";
      voiceId: string;
      tier: string;
      category: string;
      /** The voice a call speaks with instead; absent when the refused voice is the house voice itself. */
      fallbackVoiceId?: string;
      /** For the operator: what is wrong and what to do. */
      message: string;
    };

/** How long a verdict is kept: a plan change or a new voice shows within this. */
const VERDICT_TTL_MS = 10 * 60_000;
/** How long a call start waits for the reads before going ahead with the voice as it is. */
const DEFAULT_BUDGET_MS = 3_000;

const verdicts = new Map<string, { at: number; verdict: VoicePlanVerdict }>();

export function __resetVoicePlanChecksForTests(): void {
  verdicts.clear();
}

function cacheKey(apiKey: string, baseUrl: string | undefined, voiceId: string): string {
  // The key itself never sits in memory longer than the call needs it.
  const keyId = createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
  return `${keyId}|${baseUrl ?? ""}|${voiceId}`;
}

function refusalMessage(voiceLabel: string, fallbackVoiceId: string | undefined): string {
  const instead = fallbackVoiceId
    ? "Calls speak with one of ElevenLabs' premade voices instead."
    : "Calls cannot speak until the voice changes.";
  return (
    `Your ElevenLabs plan can't use the voice ${voiceLabel} through the API: it is a Voice Library voice, and the free plan speaks only ElevenLabs' premade voices. ` +
    `${instead} Choose one of the premade voices for this agent on its Voice page (or ask the assistant to), or upgrade the ElevenLabs plan.`
  );
}

async function readVerdict(input: {
  apiKey: string;
  baseUrl?: string;
  voiceId: string;
  voiceName?: string;
}): Promise<VoicePlanVerdict> {
  const { apiKey, baseUrl, voiceId } = input;
  const [account, voice] = await Promise.all([
    readElevenLabsAccount({ apiKey, baseUrl }).catch(() => undefined),
    readElevenLabsVoice({ apiKey, baseUrl, voiceId }).catch(() => undefined),
  ]);
  if (!account?.ok || !voice) {
    return { refused: false };
  }
  const tier = account.account.tier;
  const category = voice.category ?? "";
  if (!elevenLabsPlanRefusesVoice({ tier, category })) {
    return { refused: false };
  }
  const house = HOUSE_SPEECH_VOICES.elevenlabs;
  const fallbackVoiceId = house && house !== input.voiceId ? house : undefined;
  const label = `"${input.voiceName?.trim() || input.voiceId}"`;
  return {
    refused: true,
    provider: "elevenlabs",
    voiceId: input.voiceId,
    tier,
    category,
    ...(fallbackVoiceId ? { fallbackVoiceId } : {}),
    message: refusalMessage(label, fallbackVoiceId),
  };
}

/**
 * The verdict for one voice on one ElevenLabs key, kept for ten minutes per
 * key and voice. `budgetMs` bounds the wait: past it the answer is "not
 * refused" and nothing is kept, so the next ask reads again.
 */
export async function checkElevenLabsVoicePlan(input: {
  apiKey: string;
  baseUrl?: string;
  voiceId: string;
  /** The name the agent's config gives the voice, for the operator's message. */
  voiceName?: string;
  budgetMs?: number;
  now?: () => number;
}): Promise<VoicePlanVerdict> {
  const now = input.now ?? Date.now;
  const key = cacheKey(input.apiKey, input.baseUrl, input.voiceId);
  const kept = verdicts.get(key);
  if (kept && now() - kept.at < VERDICT_TTL_MS) {
    return kept.verdict;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), input.budgetMs ?? DEFAULT_BUDGET_MS);
  });
  try {
    const verdict = await Promise.race([readVerdict(input), timedOut]);
    if (!verdict) {
      return { refused: false };
    }
    verdicts.set(key, { at: now(), verdict });
    return verdict;
  } finally {
    clearTimeout(timer);
  }
}
