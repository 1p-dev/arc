// THE single, isolated place that lists the media-understanding adapters shipped
// with the runtime. The provider registry registers these as BUILT-INS, so they
// are available regardless of whether the provider's plugin extension is loaded
// at runtime -- mirroring src/image-generation/bundled-providers.ts and speech
// (src/tts/provider-registry.ts). In the v2 model system the provider extensions
// are no longer loaded just to serve chat dispatch (and platform configs may
// carry a plugins.allow list that excludes every bundled extension), so these
// adapters would otherwise never register and the image/audio/video tools fail
// with "No media-understanding provider registered for <provider>".
//
// To add a media-understanding provider: import its provider const and add it to
// the array below. That is the only edit needed here. The adapter itself lives in
// extensions/<provider>/media-understanding-provider.ts (credentials resolved at
// call time).
//
// Built-ins are additive: the registry registers them first, then still applies
// plugin / active-registry providers on top (which override a built-in sharing
// the same id), so overrides and community plugins keep working.

import { anthropicMediaUnderstandingProvider } from "../../extensions/anthropic/media-understanding-provider.js";
import { cliproxyMediaUnderstandingProvider } from "../../extensions/cliproxy/media-understanding-provider.js";
import { deepgramMediaUnderstandingProvider } from "../../extensions/deepgram/media-understanding-provider.js";
import { googleMediaUnderstandingProvider } from "../../extensions/google/media-understanding-provider.js";
import { groqMediaUnderstandingProvider } from "../../extensions/groq/media-understanding-provider.js";
import {
  minimaxMediaUnderstandingProvider,
  minimaxPortalMediaUnderstandingProvider,
} from "../../extensions/minimax/media-understanding-provider.js";
import { mistralMediaUnderstandingProvider } from "../../extensions/mistral/media-understanding-provider.js";
import { moonshotMediaUnderstandingProvider } from "../../extensions/moonshot/media-understanding-provider.js";
import {
  openaiCodexMediaUnderstandingProvider,
  openaiMediaUnderstandingProvider,
} from "../../extensions/openai/media-understanding-provider.js";
import { xaiMediaUnderstandingProvider } from "../../extensions/xai/media-understanding-provider.js";
import { zaiMediaUnderstandingProvider } from "../../extensions/zai/media-understanding-provider.js";
import { elevenLabsMediaUnderstandingProvider } from "./elevenlabs-provider.js";
import { playerOneVoiceMediaUnderstandingProvider } from "./player-one-voice-provider.js";
import type { MediaUnderstandingProvider } from "./types.js";

export const BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS: readonly MediaUnderstandingProvider[] = [
  anthropicMediaUnderstandingProvider,
  cliproxyMediaUnderstandingProvider,
  deepgramMediaUnderstandingProvider,
  // Runtime-owned, not an extension: the platform's voice-only provider (canon/player-one-voice.ts).
  playerOneVoiceMediaUnderstandingProvider,
  // Runtime-owned, not an extension: ElevenLabs' voice stack. It transcribes on ElevenLabs' connection.
  elevenLabsMediaUnderstandingProvider,
  googleMediaUnderstandingProvider,
  groqMediaUnderstandingProvider,
  minimaxMediaUnderstandingProvider,
  minimaxPortalMediaUnderstandingProvider,
  mistralMediaUnderstandingProvider,
  moonshotMediaUnderstandingProvider,
  openaiMediaUnderstandingProvider,
  openaiCodexMediaUnderstandingProvider,
  xaiMediaUnderstandingProvider,
  zaiMediaUnderstandingProvider,
];
