// Where a harness subagent's composer would be: it takes no message, since only
// the harness chat that started it runs it (Frank, 2026-11-21). The harness's
// name comes from its id, and "the main chat" opens that harness chat.
import { useNavigate } from "react-router-dom";
import { harnessSubagentNoticeText } from "@/lib/acp-harness";

export function HarnessSubagentNotice({ harness, parentSessionKey }: { harness: string; parentSessionKey: string }) {
  const navigate = useNavigate();
  const text = harnessSubagentNoticeText(harness);
  return (
    <span data-harness-subagent-notice="true">
      {text.lead}
      <button
        type="button"
        className="underline underline-offset-2 hover:text-foreground"
        onClick={() => navigate(`/chat/${parentSessionKey.replaceAll(":", "/")}`)}
      >
        {text.link}
      </button>
      {text.tail}
    </span>
  );
}
