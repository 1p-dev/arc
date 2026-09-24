/**
 * The fixture catalogue with a fixture voice provider's file (easy-fixture-am,
 * its speech, transcription and realtime blocks) also served under a real voice
 * provider's id. audio_say and Full Realtime only run on a real provider
 * (ElevenLabs, OpenAI), so a test of their model resolution needs that
 * provider's blocks to hold fixture rows, never real ones. The fake ids stay
 * fake; only the provider's name is real.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FIXTURE_CATALOGUE_DIR, loadFixtureCatalogue } from "../../test/helpers/models.js";
import { currentCatalogue, replaceCatalogue } from "../catalog/catalogue-holder.js";

const FIXTURE_VOICE_PROVIDER = "easy-fixture-am";

/** Installs it; returns the function that puts the previous catalogue back. */
export function installFixtureVoiceProviderAs(realProvider: string): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-models-catalogue-"));
  try {
    for (const name of fs.readdirSync(FIXTURE_CATALOGUE_DIR)) {
      fs.copyFileSync(path.join(FIXTURE_CATALOGUE_DIR, name), path.join(dir, name));
    }
    const source = fs.readFileSync(path.join(FIXTURE_CATALOGUE_DIR, `${FIXTURE_VOICE_PROVIDER}.jsonc`), "utf8");
    fs.writeFileSync(
      path.join(dir, `${realProvider}.jsonc`),
      source.replace(`"provider": "${FIXTURE_VOICE_PROVIDER}"`, `"provider": "${realProvider}"`),
    );
    const previous = currentCatalogue();
    replaceCatalogue(loadFixtureCatalogue(dir));
    return () => replaceCatalogue(previous);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
