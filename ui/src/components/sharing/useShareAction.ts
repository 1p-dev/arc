import { useCallback, useState } from "react";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { shareErrorCode, type SharesGateway } from "@/gateway/sharesApi";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { useRefreshShares } from "./useChatShares";

/**
 * One person's action on a share: busy while it runs, the refusal in the
 * page's words when it fails (never the runtime's text), and a re-read of the
 * chat's shares after it, before `shares.changed` confirms it.
 */
export function useShareAction(sessionKey: string | null | undefined, options: { toastFailures?: boolean } = {}) {
  const { toastFailures = false } = options;
  const gateway = useGateway() as unknown as SharesGateway;
  const refresh = useRefreshShares(sessionKey);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ code: string; sentence: string } | null>(null);

  const run = useCallback(
    async <T,>(work: (gateway: SharesGateway) => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setFailure(null);
      try {
        return await work(gateway);
      } catch (error) {
        const code = shareErrorCode(error);
        const sentence = shareRefusalSentence(code);
        setFailure({ code, sentence });
        // Where nothing on screen can hold the sentence (a menu that closed), it is a toast.
        if (toastFailures) toast.error(sentence);
        return null;
      } finally {
        setBusy(false);
        refresh();
      }
    },
    [gateway, refresh, toastFailures],
  );

  return { gateway, busy, failure, run, clearFailure: () => setFailure(null) };
}
