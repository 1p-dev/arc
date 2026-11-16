/**
 * The Transcription list holds only models that take a file (voice notes,
 * recordings, attachments): a live-call transcriber that cannot is listened
 * with on Live calls and is no row here, so it can never be placed above the
 * line, on the real catalogue.
 */
import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import { mediaKindOrder } from "./media-kind.js";
import { transcribesFiles } from "./transcribes-files.js";
import type { MediaUnderstandingProvider } from "./types.js";

const ADAPTERS = new Map<string, MediaUnderstandingProvider>(
  ["elevenlabs", "openai", "xai", "deepgram"].map((id) => [
    id,
    { id, transcribeAudio: async () => ({ text: "" }) } as unknown as MediaUnderstandingProvider,
  ]),
);

function transcriptionOrder(stored: KindStoredLists = { routable: [], notRoutable: [] }) {
  return mediaKindOrder("transcription", {
    cfg: {},
    agentDir: "/tmp/agent",
    registry: ADAPTERS,
    managedProviders: () => [],
    authStore: { version: 1, profiles: {} } as AuthProfileStore,
    sources: { stored: () => stored, providerOrder: () => [], ignored: () => new Set() },
    blockOf: () => undefined,
  });
}

const keysOf = (order: ReturnType<typeof transcriptionOrder>) =>
  [...order.routable, ...order.notRoutable, ...order.off].map((state) => state.row.key);

describe("a model that cannot transcribe a file", () => {
  it("is ElevenLabs' realtime socket model only: every model that takes files, streaming or not, does", () => {
    expect(transcribesFiles("elevenlabs", "scribe_v2_realtime")).toBe(false);
    expect(transcribesFiles("elevenlabs", "scribe_v2")).toBe(true);
    // Streaming models the catalogue makes their provider's file default take files too.
    expect(transcribesFiles("openai", "gpt-transcribe")).toBe(true);
    expect(transcribesFiles("xai", "grok-voice-transcribe-2.0")).toBe(true);
    expect(transcribesFiles("deepgram", "nova-3")).toBe(true);
    // A model the catalogue does not list is taken at its word.
    expect(transcribesFiles("elevenlabs", "a-private-model")).toBe(true);
  });

  it("is no row of the Transcription list, while its provider's file model is", () => {
    const keys = keysOf(transcriptionOrder());
    expect(keys).toContain("elevenlabs/scribe_v2");
    expect(keys).not.toContain("elevenlabs/scribe_v2_realtime");
  });

  it("can never be placed above the line: a stored place, allow or switch brings no row back", () => {
    const order = transcriptionOrder({
      routable: ["elevenlabs/scribe_v2_realtime", "elevenlabs/scribe_v2"],
      notRoutable: [],
      allowed: ["elevenlabs/scribe_v2_realtime"],
    });
    expect(keysOf(order)).not.toContain("elevenlabs/scribe_v2_realtime");
    expect(order.candidates[0]?.key).toBe("elevenlabs/scribe_v2");
  });
});
