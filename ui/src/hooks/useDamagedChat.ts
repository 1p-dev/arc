import { useCallback, useState } from "react";
import type { DamagedChat } from "@/lib/damaged-chat";

/**
 * Whether the open chat's stored settings are damaged, as last read or as a refused send said. Kept with the key it was
 * said about, so a switch to another chat never shows it for a frame.
 */
export function useDamagedChat(sessionKey: string | null): {
  damagedChat: DamagedChat | null;
  /** Record what an answer said about `key`; null when the chat is healthy. Repeating the same answer changes nothing. */
  noteDamagedChat: (key: string, damaged: DamagedChat | null) => void;
} {
  const [state, setState] = useState<{ key: string; damaged: DamagedChat } | null>(null);

  const noteDamagedChat = useCallback((key: string, damaged: DamagedChat | null) => {
    setState((current) => {
      if (!damaged) return current?.key === key ? null : current;
      if (current?.key === key && current.damaged.replaceable === damaged.replaceable) return current;
      return { key, damaged };
    });
  }, []);

  return { damagedChat: state !== null && state.key === sessionKey ? state.damaged : null, noteDamagedChat };
}
