import { curatedDefaultFor, curatedKindModel } from "../catalog/curated-models.js";

/**
 * Whether a transcription model can transcribe a file (a voice note, a
 * recording, an audio attachment), which is all the Transcription list is read
 * for. A row that streams and that the catalogue does not make its provider's
 * file default, beside a file default of its own, is the provider's live-call
 * transcriber only: ElevenLabs' Scribe v2 Realtime is its realtime socket's
 * only model, and its file endpoint refuses it. Such a row is no row of the
 * Transcription list, so it can never be placed above the line there; a call
 * still listens with it, picked on Live calls (Listens with).
 *
 * The catalogue has no "files" fact of its own yet: the voice-routing plan's
 * phase 4 (one table of what each provider can do) replaces this reading.
 * A model the catalogue does not list (one written by hand) is taken at its
 * word.
 */
export function transcribesFiles(provider: string, model: string): boolean {
  const row = curatedKindModel("transcription", provider, model);
  if (!row?.realtime) {
    return true;
  }
  if (row.defaultFor?.includes("transcription")) {
    return true;
  }
  const fileDefault = curatedDefaultFor(provider, "transcription");
  return fileDefault === undefined || fileDefault === row.id;
}
