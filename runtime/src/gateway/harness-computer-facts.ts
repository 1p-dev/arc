/**
 * What the gateway knows of a paired computer now, as a harness's place check reads it, from the computer's node record:
 * the live registry's for a session's start (`harness-computer-deps.ts`), or `node.list`'s row for `harness_setup`
 * (`agents/harnesses/setup-computer-check.ts`), so both judge the same facts.
 */

import type { HarnessComputerDeps } from "../acp/harness-client/computer-session.js";
import {
  readSidekickProcessStreamLimitFromCaps,
  sidekickNodeServesProcessStreamOpenKeys,
  sidekickNodeServesProcessStreamRelay,
} from "../infra/sidekick-process-stream.js";

type HarnessComputerFacts = ReturnType<HarnessComputerDeps["facts"]>;

/** The parts of a connected computer's record its facts are read from. */
export type HarnessComputerNode = {
  caps?: string[];
  commands?: string[];
  platform?: string;
  version?: string;
  label?: string;
  displayName?: string;
  connId?: string;
};

/** The facts of a connected computer, or `connected: false` for none. */
export function harnessComputerFacts(node: HarnessComputerNode | undefined): HarnessComputerFacts {
  if (!node) {
    return { connected: false };
  }
  const streamLimit = readSidekickProcessStreamLimitFromCaps(node.caps);
  const displayName = node.label ?? node.displayName;
  return {
    connected: true,
    relay: sidekickNodeServesProcessStreamRelay(node),
    openKeys: sidekickNodeServesProcessStreamOpenKeys(node),
    ...(streamLimit !== undefined ? { streamLimit } : {}),
    ...(node.connId ? { connection: node.connId } : {}),
    ...(node.platform ? { platform: node.platform } : {}),
    ...(node.version ? { sidekickVersion: node.version } : {}),
    ...(displayName ? { displayName } : {}),
  };
}
