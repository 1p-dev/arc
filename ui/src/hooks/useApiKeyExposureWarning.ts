import { useCallback, useRef, useState } from "react";
import {
  detectPotentialApiKey,
  readApiKeyWarningDisabled,
  writeApiKeyWarningDisabled,
} from "@/lib/api-key-exposure";

export interface ApiKeyExposureWarningController {
  open: boolean;
  warningDisabled: boolean;
  requestSend: (text: string, send: () => void) => void;
  dismissWarning: () => void;
  sendAnyway: () => void;
  setWarningDisabled: (disabled: boolean) => void;
}

export function useApiKeyExposureWarning(): ApiKeyExposureWarningController {
  const [open, setOpen] = useState(false);
  const [warningDisabled, setWarningDisabledState] = useState(readApiKeyWarningDisabled);
  const pendingSendRef = useRef<(() => void) | null>(null);

  const dismissWarning = useCallback(() => {
    pendingSendRef.current = null;
    setOpen(false);
  }, []);

  const sendAnyway = useCallback(() => {
    const pendingSend = pendingSendRef.current;
    pendingSendRef.current = null;
    setOpen(false);
    pendingSend?.();
  }, []);

  const setWarningDisabled = useCallback((disabled: boolean) => {
    setWarningDisabledState(disabled);
    writeApiKeyWarningDisabled(disabled);
  }, []);

  // Read afresh on every send, not from this hook's state: the warning is turned back on from Chat settings, away
  // from the composer that holds this hook.
  const requestSend = useCallback((text: string, send: () => void) => {
    if (readApiKeyWarningDisabled() || detectPotentialApiKey(text) === null) {
      send();
      return;
    }
    pendingSendRef.current = send;
    setOpen(true);
  }, []);

  return {
    open,
    warningDisabled,
    requestSend,
    dismissWarning,
    sendAnyway,
    setWarningDisabled,
  };
}
