import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";

/** Finding a voice in a provider's list: the search, the traits it filters by, and the groups it is drawn in. */

export type VoiceTrait = "gender" | "accent" | "age" | "useCase";
export type VoiceFilters = Partial<Record<VoiceTrait, string>>;

export const VOICE_TRAIT_LABELS: Readonly<Record<VoiceTrait, string>> = {
  gender: "Gender",
  accent: "Accent",
  age: "Age",
  useCase: "Use case",
};

export const VOICE_TRAITS = Object.keys(VOICE_TRAIT_LABELS) as VoiceTrait[];

export function traitLabel(value: string): string {
  return value.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/** The values each trait has in this list; a trait no voice states has none, and draws no filter. */
export function traitOptions(voices: readonly VoiceProviderVoiceRecord[]): Record<VoiceTrait, string[]> {
  const of = (trait: VoiceTrait) =>
    [...new Set(voices.map((voice) => voice[trait]).filter((value): value is string => Boolean(value)))].sort();
  return { gender: of("gender"), accent: of("accent"), age: of("age"), useCase: of("useCase") };
}

export function findVoices(
  voices: readonly VoiceProviderVoiceRecord[],
  search: string,
  filters: VoiceFilters,
): VoiceProviderVoiceRecord[] {
  const needle = search.trim().toLowerCase();
  return voices.filter((voice) => {
    if (VOICE_TRAITS.some((trait) => filters[trait] && voice[trait] !== filters[trait])) return false;
    if (!needle) return true;
    return [voice.name, voice.category, voice.accent, voice.gender, voice.age, voice.description, voice.useCase].some(
      (text) => text?.toLowerCase().includes(needle),
    );
  });
}

/** ElevenLabs' categories for a voice the account made or added; the rest are the provider's own. */
const YOUR_CATEGORIES = new Set(["cloned", "generated", "professional"]);

/** The account's own voices first, then the provider's, each group in the list's order. */
export function voiceGroups(
  voices: readonly VoiceProviderVoiceRecord[],
  providerLabel: string | undefined,
): Array<{ label: string; voices: VoiceProviderVoiceRecord[] }> {
  const yours = voices.filter((voice) => YOUR_CATEGORIES.has(voice.category?.toLowerCase() ?? ""));
  const theirs = voices.filter((voice) => !yours.includes(voice));
  return [
    { label: "Your voices", voices: yours },
    { label: providerLabel ? `${providerLabel} library` : "Library", voices: theirs },
  ].filter((group) => group.voices.length > 0);
}
