/**
 * What a Fast voice call says while it connects (`startup_cues` in the voice bot's `bot.py`): its opening, in which
 * Fast Chat names itself and the agent, then "I'm listening". The English is Frank's (2026-11-16): "Hi, I'm fast chat,
 * I can check things with mai - i'm listening".
 *
 * They are said in the call's language (ARC, 2026-11-17, after a call in French opened in English): the languages most
 * calls are in have their own words here, and a call in any other language opens in English. The voice bot's speech
 * service says them as written, so they spend no model turn.
 *
 * It imports only language-tag.ts, which imports nothing: the realtime session builder and its tests read it, and tests
 * that mock the builder still get the real one. A chained call's cues are in connection-cues.ts.
 */
import { primaryLanguage } from "./language-tag.js";

/**
 * What the Fast voice calls itself: Fast Chat, a quick voice that checks things with the agent, never the agent (Frank,
 * 2026-11-16, of the opening; before that "it's a voice assistant for me and MAI").
 */
export const FAST_VOICE_ASSISTANT_NAME = "Fast Chat";

type OpeningWords = {
  /** The opening of a call whose voice reaches the agent through its tools. */
  checks: (me: string, agent: string) => string;
  /** The opening of a call with no tools, which can only take notes for the agent. */
  notes: (me: string, agent: string) => string;
  /** What it says once the caller can talk. */
  listening: string;
};

const ENGLISH: OpeningWords = {
  checks: (me, agent) => `Hi, I'm ${me}. I can check things with ${agent}.`,
  notes: (me, agent) => `Hi, I'm ${me}. I can take notes for ${agent}.`,
  listening: "I'm listening.",
};

/** By the language's ISO 639-1 code, as the call's transcription takes it (`realtime_language.py`). */
const OPENING_WORDS: ReadonlyMap<string, OpeningWords> = new Map([
  ["en", ENGLISH],
  [
    "fr",
    {
      checks: (me, agent) => `Bonjour, je suis ${me}. Je peux vérifier des choses avec ${agent}.`,
      notes: (me, agent) => `Bonjour, je suis ${me}. Je peux prendre des notes pour ${agent}.`,
      listening: "Je vous écoute.",
    },
  ],
  [
    "de",
    {
      checks: (me, agent) => `Hallo, ich bin ${me}. Ich kann Dinge mit ${agent} abklären.`,
      notes: (me, agent) => `Hallo, ich bin ${me}. Ich kann Notizen für ${agent} machen.`,
      listening: "Ich höre zu.",
    },
  ],
  [
    "es",
    {
      checks: (me, agent) => `Hola, soy ${me}. Puedo consultar cosas con ${agent}.`,
      notes: (me, agent) => `Hola, soy ${me}. Puedo tomar notas para ${agent}.`,
      listening: "Te escucho.",
    },
  ],
  [
    "it",
    {
      checks: (me, agent) => `Ciao, sono ${me}. Posso verificare delle cose con ${agent}.`,
      notes: (me, agent) => `Ciao, sono ${me}. Posso prendere appunti per ${agent}.`,
      listening: "Ti ascolto.",
    },
  ],
  [
    "pt",
    {
      // Said the same way in Portugal and Brazil: the call's language is "pt" for both.
      checks: (me, agent) => `Olá, sou o ${me}. Posso verificar coisas com ${agent}.`,
      notes: (me, agent) => `Olá, sou o ${me}. Posso tomar notas para ${agent}.`,
      listening: "Pode falar.",
    },
  ],
  [
    "nl",
    {
      checks: (me, agent) => `Hoi, ik ben ${me}. Ik kan dingen navragen bij ${agent}.`,
      notes: (me, agent) => `Hoi, ik ben ${me}. Ik kan notities maken voor ${agent}.`,
      listening: "Ik luister.",
    },
  ],
]);

/** The languages a Fast voice call opens in with words of their own; a call in any other opens in English. */
export const FAST_VOICE_OPENING_LANGUAGES: readonly string[] = [...OPENING_WORDS.keys()];

/** The words for a call in this language, by the tag's language ("fr-CA" is French), else English's. */
function openingWords(language: string | undefined): OpeningWords {
  return OPENING_WORDS.get(primaryLanguage(language)) ?? ENGLISH;
}

/**
 * The call's opening, said while it connects in place of the chained call's "Just a moment, connecting.". It is the
 * whole of the introduction: the model is told the caller heard it and does not introduce itself again.
 */
export function fastVoiceOpening(agentName: string, withTools = true, language?: string): string {
  const words = openingWords(language);
  // Without tools it cannot check anything with the agent, only take notes for it.
  return withTools
    ? words.checks(FAST_VOICE_ASSISTANT_NAME, agentName)
    : words.notes(FAST_VOICE_ASSISTANT_NAME, agentName);
}

/** All a new call says while it connects, in order and in its language: its opening, then "I'm listening". */
export function fastVoiceCues(agentName: string, withTools: boolean, language?: string): string[] {
  return [fastVoiceOpening(agentName, withTools, language), openingWords(language).listening];
}
