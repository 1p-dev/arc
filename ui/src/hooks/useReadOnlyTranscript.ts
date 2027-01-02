import { harnessSubagentOfChat, isAcpSessionEnded } from "@/lib/acp-harness";
import { isAcpHarnessSession, isEngramSession } from "@/lib/agent-detail-policy";
import { useSessionGroup } from "@/monitors/hooks";

/** Whether a chat is only read, wherever it or a part of it is shown, and why where the page says so. */
export function useReadOnlyTranscript(sessionKey: string | null | undefined): {
  readOnly: boolean;
  acpEnded: boolean;
  harnessSubagent: ReturnType<typeof harnessSubagentOfChat>;
} {
  // ACP harness children are a first-class conversation surface: typing sends
  // a prompt turn on the named harness session (the runtime routes by the
  // session key). They only revert to read-only once the session has ENDED --
  // deliberately closed, or a one-shot whose task finished. A dead queue
  // owner is NOT ended (the next prompt revives the session). The liveness
  // signal rides the session-group query this chat already issues (same
  // react-query key as the header controls; refreshed by the existing
  // session-index event subscription) -- no extra RPCs, no polling.
  const acpChatSession = isAcpHarnessSession(sessionKey);
  const acpSessionGroup = useSessionGroup(acpChatSession ? (sessionKey ?? null) : null);
  const acpEnded = acpChatSession && isAcpSessionEnded({ sessionKey, group: acpSessionGroup });
  // A harness's own subagent is a helper session only its harness chat runs: no composer, and a notice
  // pointing at that chat. Read from its row (runtime state), on the same cached group query.
  const subagentShaped = Boolean(sessionKey?.includes(":subagent:"));
  const subagentGroup = useSessionGroup(subagentShaped ? (sessionKey ?? null) : null);
  const harnessSubagent = harnessSubagentOfChat({ sessionKey, group: subagentGroup });
  return { readOnly: isEngramSession(sessionKey ?? "") || acpEnded || harnessSubagent !== null, acpEnded, harnessSubagent };
}
