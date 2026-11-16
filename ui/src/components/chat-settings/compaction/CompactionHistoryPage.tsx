import type { ChatSettingsPageProps } from "../contract";
import { CompactNowRow } from "./CompactNowRow";
import { PastCompactions } from "./PastCompactions";
import { useCompactNow } from "./useCompactNow";
import { useCompactionHistory } from "./useCompactionHistory";

/**
 * Compaction › History: "Compact now", the page's action, with how a compaction is going (`CompactNowRow`), then the
 * chat's finished compactions (`PastCompactions`), which a compaction that ends reads again, so a press ends in a new
 * row under it. It is given the session key and whether the chat is read-only and nothing else, and reads its own
 * data. The default export is what the section's list loads lazily.
 */
export default function CompactionHistoryPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  const { history, reload, retry } = useCompactionHistory(sessionKey);
  const { phase, notice, press } = useCompactNow(sessionKey, reload);
  return (
    <div data-compaction-history-page>
      <CompactNowRow readOnly={readOnly} phase={phase} notice={notice} onPress={() => void press()} />
      <PastCompactions history={history} onRetry={retry} />
    </div>
  );
}
