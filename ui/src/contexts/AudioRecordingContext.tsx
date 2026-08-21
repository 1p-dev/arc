/* eslint-disable react-refresh/only-export-components */
/**
 * Context for audio recording in chat.
 *
 * Provides a `sendAudio` callback that the Composer's recorder calls
 * when the user finishes recording. The callback is wired up by
 * AgentRuntimeProvider to handle workspace upload and message send.
 */

import { createContext, useContext, useRef } from "react";
import type { ReactNode } from "react";
import type { AudioRecordingResult } from "@/hooks/useAudioRecorder";

export interface AudioChunkMeta {
  seq: number;
  isFinal: boolean;
}

interface AudioRecordingContextValue {
  /** Send an audio blob as a chat message. Wired by AgentRuntimeProvider. */
  /** `draftAttachments` are the composer's pending files: they travel WITH the
   *  voice note in one turn rather than being left behind (#536). */
  sendAudio: (
    recording: AudioRecordingResult,
    draftAttachments?: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
  ) => Promise<void>;
  /** Append a streaming audio chunk; the final chunk starts one durable agent turn. */
  sendAudioChunk: (blob: Blob, meta: AudioChunkMeta) => Promise<void>;
}

const AudioRecordingContext = createContext<AudioRecordingContextValue | null>(null);

export function AudioRecordingProvider({
  onSendAudio,
  onSendAudioChunk,
  children,
}: {
  onSendAudio: (
    recording: AudioRecordingResult,
    draftAttachments?: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
  ) => Promise<void>;
  onSendAudioChunk: (blob: Blob, meta: AudioChunkMeta) => Promise<void>;
  children: ReactNode;
}) {
  // Stable refs so the context value doesn't change on every render
  const sendRef = useRef(onSendAudio);
  sendRef.current = onSendAudio;
  const sendChunkRef = useRef(onSendAudioChunk);
  sendChunkRef.current = onSendAudioChunk;

  const stableValue = useRef<AudioRecordingContextValue>({
    sendAudio: (
      recording: AudioRecordingResult,
      draftAttachments?: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
    ) => sendRef.current(recording, draftAttachments),
    sendAudioChunk: (blob: Blob, meta: AudioChunkMeta) => sendChunkRef.current(blob, meta),
  });

  return (
    <AudioRecordingContext.Provider value={stableValue.current}>
      {children}
    </AudioRecordingContext.Provider>
  );
}

export function useAudioRecording(): AudioRecordingContextValue {
  const ctx = useContext(AudioRecordingContext);
  if (!ctx) throw new Error("useAudioRecording must be used within AudioRecordingProvider");
  return ctx;
}
