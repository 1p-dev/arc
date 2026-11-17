/**
 * What the voice bot says while a call connects (`startup_cues` in the voice bot's `bot.py`), and which start of a
 * call is given it (ARC, 2026-11-17): a new call says its cues in its language, and a reconnect of the live call says
 * none. Chained and Fast voice calls alike: a Fast voice call's cues are its opening and "I'm listening"
 * (`fastVoiceCues`), a chained call's are below.
 *
 * The voice bot's speech service says them as written, so they spend no model turn and never reach the transcript.
 * A voice bot that predates them says its own English cues on every connection, as before.
 *
 * It imports only language-tag.ts, which imports nothing, so tests that mock the gateway's voice methods still get the
 * real one.
 */
import { primaryLanguage } from "./language-tag.js";

type ChainedCallWords = {
  /** While the call's speech services connect. */
  connecting: string;
  /** Once the caller can talk. */
  listening: string;
};

/** The voice bot's own words before the runtime gave any (`STARTUP_CUES` in `bot.py`), unchanged. */
const ENGLISH: ChainedCallWords = {
  connecting: "Just a moment, connecting.",
  listening: "Listening, go ahead!",
};

/** By the language's ISO 639-1 code: the languages a Fast voice call opens in with words of their own. */
const CHAINED_CALL_WORDS: ReadonlyMap<string, ChainedCallWords> = new Map([
  ["en", ENGLISH],
  ["fr", { connecting: "Un instant, connexion en cours.", listening: "Je vous écoute, allez-y !" }],
  ["de", { connecting: "Einen Moment, die Verbindung wird hergestellt.", listening: "Ich höre zu, los geht's!" }],
  ["es", { connecting: "Un momento, conectando.", listening: "Te escucho, ¡adelante!" }],
  ["it", { connecting: "Un attimo, mi sto collegando.", listening: "Ti ascolto, dimmi pure!" }],
  // Said the same way in Portugal and Brazil: the call's language is "pt" for both.
  ["pt", { connecting: "Um momento, conexão em curso.", listening: "Pronto, pode falar!" }],
  ["nl", { connecting: "Een moment, ik maak verbinding.", listening: "Ik luister, ga je gang!" }],
]);

/** The languages a chained call's cues have words of their own in; a call in any other says them in English. */
export const CHAINED_CALL_CUE_LANGUAGES: readonly string[] = [...CHAINED_CALL_WORDS.keys()];

/** A chained call's cues, in order, in the call's language by the tag's language ("fr-CA" is French), else English. */
export function chainedCallCues(language?: string): string[] {
  const words = CHAINED_CALL_WORDS.get(primaryLanguage(language)) ?? ENGLISH;
  return [words.connecting, words.listening];
}

/**
 * What a start of a call is given to say while it connects (`connectionCues` on the call's record): a new call's cues,
 * and an empty list for a reconnect of the live call. Undefined leaves the voice bot its own English cues.
 */
export function connectionCuesForStart(start: {
  /** The live call this start reconnects: any start on its chat while the call is live (`preexistingCall`). */
  reconnecting?: { connectionCues?: readonly string[] };
  /** The Fast voice call this start runs, with its cues when its voice bot speaks the opening (`fastVoiceCues`). */
  realtime?: { cues?: string[] };
  /** The call's language (its `sttLanguage`). */
  language?: string;
}): string[] | undefined {
  if (start.reconnecting) {
    // Its caller heard them when the call first connected. A call that was given none keeps the voice bot's own: a
    // Fast voice call on a voice bot that does not speak the opening.
    return start.reconnecting.connectionCues ? [] : undefined;
  }
  return start.realtime ? start.realtime.cues : chainedCallCues(start.language);
}
