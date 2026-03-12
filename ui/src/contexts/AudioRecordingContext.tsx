/**
 * Context for audio recording in chat.
 *
 * Provides a `sendAudio` callback that the Composer's recorder calls
 * when the user finishes recording. The callback is wired up by
 * AgentRuntimeProvider to handle workspace upload and message send.
 */

import { createContext, useContext, useRef } from "react";
import type { ReactNode } from "react";

interface AudioRecordingContextValue {
  /** Send an audio blob as a chat message. Wired by AgentRuntimeProvider. */
  sendAudio: (blob: Blob) => Promise<void>;
}

const AudioRecordingContext = createContext<AudioRecordingContextValue | null>(null);

export function AudioRecordingProvider({
  onSendAudio,
  children,
}: {
  onSendAudio: (blob: Blob) => Promise<void>;
  children: ReactNode;
}) {
  // Stable ref so the context value doesn't change on every render
  const sendRef = useRef(onSendAudio);
  sendRef.current = onSendAudio;

  const stableValue = useRef<AudioRecordingContextValue>({
    sendAudio: (blob: Blob) => sendRef.current(blob),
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
