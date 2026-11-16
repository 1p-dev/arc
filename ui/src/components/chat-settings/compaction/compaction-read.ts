import type { GatewayClient } from "@/gateway/client";
import { readCompactionAnswer } from "./compaction-answer";
import type { CompactionRead } from "./compaction-types";

/**
 * The one place the tab reads a chat's compaction settings, what they come to
 * on its model, and why a value was clamped or does not apply: the gateway's
 * `sessions.compaction.get` (scope `operator.read`, params `{ key }`;
 * private-repo/1p/plans/session-compaction-strategies/tasks.md, task 5.1).
 * It answers with the chat's own record, the defaults, what is in force and
 * where each value comes from, the figures on the chat's model, and the idle
 * block. `compaction-answer.ts` maps it to what the tab shows; a failure here
 * is the tab's "could not be loaded".
 */
export async function readCompaction(gateway: GatewayClient, sessionKey: string): Promise<CompactionRead> {
  const response = await gateway.request("sessions.compaction.get", { key: sessionKey });
  if (!response.ok) throw new Error("The compaction settings could not be read.");
  const read = readCompactionAnswer(response.payload);
  if (!read) throw new Error("The compaction settings came back in a form the tab cannot read.");
  return read;
}
