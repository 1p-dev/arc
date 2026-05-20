/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext } from "react";

export type VoiceSendFn = (text: string, extraSystemPrompt: string, displayText: string) => void;

const VoiceSendCtx = createContext<React.RefObject<VoiceSendFn | null>>({ current: null });

export const VoiceSendProvider = VoiceSendCtx.Provider;

export function useVoiceSendRef(): React.RefObject<VoiceSendFn | null> {
  return useContext(VoiceSendCtx);
}