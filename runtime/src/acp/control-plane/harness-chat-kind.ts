import { sessionIndexSetHarnessMode } from "../../chat-catalog/session-index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessModeOf } from "../../sessions/session-kind.js";
import { upsertAcpSessionMeta } from "../runtime/session-meta.js";

const log = createSubsystemLogger("acp/harness-chat-kind");

/**
 * The ACP manager's write of a session's ACP meta, plus the catalogue row's
 * harness mode.
 *
 * A harness chat's kind depends on how it was started: a persistent one is a
 * chat the operator can type into and the list shows it as one, a one-shot
 * stays a helper (`deriveChatKind`). The mode is written here, in the one
 * place the manager writes it, the moment it first changes, so a chat is
 * listed right from its spawn. Best-effort, as every projection onto the
 * catalogue is: a failed write costs a chat filed as a helper until the
 * lineage sweep reaches it, never a failed session write.
 */
export const upsertAcpSessionMetaAndKind: typeof upsertAcpSessionMeta = async (params) => {
  let previousMode: string | undefined;
  const entry = await upsertAcpSessionMeta({
    ...params,
    mutate: (current, currentEntry) => {
      previousMode = current?.mode;
      return params.mutate(current, currentEntry);
    },
  });
  const mode = harnessModeOf(entry?.acp?.mode);
  if (mode && mode !== previousMode) {
    try {
      sessionIndexSetHarnessMode(params.sessionKey.trim(), mode);
    } catch (err) {
      log.warn(
        `harness mode not projected for ${params.sessionKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return entry;
};
