/**
 * Factory for live streaming STT provider adapters (xAI, OpenAI, ElevenLabs).
 */

import { ElevenLabsLiveSttSession } from "./providers-elevenlabs.js";
import { OpenAiLiveSttSession } from "./providers-openai.js";
import { XaiLiveSttSession, type WebSocketFactory } from "./providers-xai.js";
import type { LiveSttConnectParams, LiveSttSession } from "./types.js";

export type LiveSttSessionFactory = (params: LiveSttConnectParams) => LiveSttSession;

export function createLiveSttSession(
  params: LiveSttConnectParams,
  createSocket?: WebSocketFactory,
): LiveSttSession {
  const provider = params.provider.trim().toLowerCase();
  if (provider === "xai") {
    return new XaiLiveSttSession(params, createSocket);
  }
  if (provider === "openai") {
    return new OpenAiLiveSttSession(params, createSocket);
  }
  if (provider === "elevenlabs") {
    return new ElevenLabsLiveSttSession(params, createSocket);
  }
  throw new Error(`Unsupported live dictation provider: ${params.provider}`);
}
