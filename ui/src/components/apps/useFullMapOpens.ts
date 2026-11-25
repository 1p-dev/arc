import { useCallback, useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { loadFullMapOpens, saveFullMapOpens, type FullMapOpens, type FullMapTarget } from "@/lib/app-panel-view";

/**
 * Where "Open full map" opens, for the settings pages: every chat's choice and the chats' own (`lib/app-panel-view.ts`),
 * read from the instance, and the two ways to change them. A change shows at once and is written to ui.prefs.
 */
export function useFullMapOpens(): {
  opens: FullMapOpens | null;
  setAll: (target: FullMapTarget) => void;
  setChat: (chat: string, target: FullMapTarget | null) => void;
} {
  const gateway = useGateway();
  const [opens, setOpens] = useState<FullMapOpens | null>(null);
  useEffect(() => {
    let live = true;
    void loadFullMapOpens(gateway ?? null).then((read) => {
      if (live) setOpens(read);
    });
    return () => {
      live = false;
    };
  }, [gateway]);
  const save = useCallback(
    (change: { target: FullMapTarget | null; chat?: string }) => {
      if (!gateway) return;
      setOpens((current) => {
        const base = current ?? { chats: {} };
        if (change.chat === undefined) return change.target ? { ...base, all: change.target } : { chats: base.chats };
        const { [change.chat]: _gone, ...others } = base.chats;
        return { ...base, chats: change.target ? { ...others, [change.chat]: change.target } : others };
      });
      void saveFullMapOpens(gateway, change).then(setOpens);
    },
    [gateway],
  );
  return {
    opens,
    setAll: useCallback((target: FullMapTarget) => save({ target }), [save]),
    setChat: useCallback((chat: string, target: FullMapTarget | null) => save({ target, chat }), [save]),
  };
}
