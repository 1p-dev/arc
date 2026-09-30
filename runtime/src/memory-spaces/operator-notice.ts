/**
 * Tell the operator about a Memory Space directly: the in-app bell, and any
 * channel the urgency routes to, through the operator channel's one-way
 * notification.
 *
 * Engram's own notices also land in the main chat as a system event, which
 * waits for the next turn, lives only in memory and reaches a person only when
 * the model relays it. A Space that stopped consolidating, or needs a person to
 * act, cannot rely on that (agency-agent#900, #901). Delivery is best effort
 * and never throws: a notice that cannot be delivered must not fail the repair
 * or the fault handling that raised it.
 *
 * The import is dynamic so a Memory Space reader does not carry the operator
 * channel registry in its module graph.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("memory-spaces");

/** Who these notices are from: the platform, as the resource watcher's are. */
const MEMORY_SPACE_NOTICE_SOURCE = { kind: "agent", agentId: "system" } as const;

export type MemorySpaceOperatorNotice = {
  message: string;
  urgency: "normal" | "fyi";
};

export async function notifyOperatorOfMemorySpace(notice: MemorySpaceOperatorNotice): Promise<void> {
  try {
    const { notifyOperator } = await import("../channels/operator/registry.js");
    await notifyOperator({
      message: notice.message,
      source: MEMORY_SPACE_NOTICE_SOURCE,
      urgency: notice.urgency,
    });
  } catch (error) {
    log.warn(
      `Memory Space operator notice was not delivered: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
