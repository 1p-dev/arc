/**
 * The routing table for a person's new chat. The table's reader answers an empty table when its store can't be opened,
 * which is right for a turn that must run and wrong here: the chat would open on Arc, though its agent may be set to
 * run in a coding harness. So a failed read is told from an empty table, and tried once more.
 */

import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isRoutingStoreReadable, readRoutingTable, resetRoutingStoreFailure } from "../routing/store.js";

const log = createSubsystemLogger("agent-harness");

export const START_ROUTING_UNREADABLE = {
  code: "routing_unreadable",
  error: "Arc couldn't read where this agent runs. Try again in a moment. Nothing was started.",
} as const;

function readOrThrow(): ModelRoutingConfig {
  if (!isRoutingStoreReadable()) {
    throw new Error("the routing store can't be opened");
  }
  return readRoutingTable();
}

/** The table, empty or missing included; undefined when it can't be read, also on a second try. */
export function readRoutingTableForStart(read: () => ModelRoutingConfig = readOrThrow): ModelRoutingConfig | undefined {
  for (const attempt of [1, 2]) {
    try {
      return read();
    } catch (error) {
      log.warn(`evt=start_routing_unread attempt=${attempt} error=${formatErrorMessage(error)}`);
      // A store that failed to open stays shut until it is told to try again.
      resetRoutingStoreFailure();
    }
  }
  return undefined;
}
