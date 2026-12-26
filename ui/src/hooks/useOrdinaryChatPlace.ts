import { useMemo } from "react";
import { listedChat } from "@/components/sidebar/recent-chats/session-rows";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useSessionIndexRead } from "@/gateway/sessionIndexReadCache";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import { useChatHarness } from "@/lib/harness-chat";
import { useAgentList } from "@/monitors/hooks";

/**
 * Where an ordinary agent's chat runs: on Arc itself, or on a coding harness. Its key doesn't say, so `known` is false
 * until something does, and nothing may name a model or a payer before that.
 *
 * What says so: the chat's own row, or its row in the chat list. Opening a harness always writes the row, so a read that
 * names none means Arc. An unsent chat (`isDraft`) is known: its draft says it.
 *
 * A chat started in this page has its row read again, since a rule can send it to a harness and a pick can be refused.
 * Until that answers, the place sent with the first message stands, so the box keeps what it showed. Once it answers,
 * only the row decides. If it fails, the draft counts no more: while it is tried again nothing is named.
 *
 * A harness agent's `:acp:` key needs none of this: the roster says it is on a harness. An ordinary agent can have such
 * a key too (`teammate start`), and it is never on Arc.
 */
export function useOrdinaryChatPlace(sessionKey: string | null, isDraft: boolean): {
  /** Null on Arc, while not known, and for a harness agent's own chat. */
  harness: string | null;
  known: boolean;
  /** Not known, and the last read failed. `readAgain` tries once more. */
  failed: boolean;
  readAgain: () => void;
} {
  const recorded = useChatHarness(sessionKey);
  const { answered, failed, failedRequest, start, readAgain } = useSessionIndexRead(sessionKey);
  const listed = useMemo(() => listedChat(sessionKey), [sessionKey]);
  const agents = useAgentList();

  if (!sessionKey) return { harness: null, known: true, failed: false, readAgain };

  const harnessKey = isAcpHarnessSession(sessionKey);
  if (harnessKey) {
    const agentId = parseAgentIdFromKey(sessionKey);
    const kind = agents.find((agent) => agent.id === agentId)?.executionKind;
    // Until the roster describes the agent, nothing says whether the harness is its usual one.
    if (kind !== "embedded") return { harness: null, known: kind === "acp", failed: kind !== "acp" && failed, readAgain };
  }

  const readSinceStart = start ? answered > start.readsBefore : false;
  const sent = start?.runOn && start.runOn !== "arc" ? start.runOn : null;
  const harness = recorded ?? (readSinceStart ? null : (listed?.harness ?? sent));
  const onArc = start
    ? readSinceStart || start.runOn === "arc" || failedRequest <= start.readsBefore
    : isDraft || answered > 0 || listed !== undefined;
  const known = harness !== null || (onArc && !harnessKey);
  return { harness, known, failed: !known && failed, readAgain };
}
