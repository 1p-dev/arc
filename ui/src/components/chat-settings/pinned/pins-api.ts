import type { GatewayClient } from "@/gateway/client";
import {
  readPinsChangeAnswer,
  readPinsListAnswer,
  type PinnedTrigger,
  type PinsChangeAnswer,
  type PinsListAnswer,
} from "./pins-answer";

/**
 * The Pinned items tab's calls, the gateway's `pins.*` methods (runtime/src/agents/pins/pins-rpc.ts): `pins.list`
 * (scope operator.read) reads a chat's items with the limits and where files can come from; `pins.add` and
 * `pins.remove` (operator.admin) change them as the operator, through the one implementation the agents' `pins`
 * tool uses, and answer with the items as they now stand. A failed call, or an answer the tab cannot read, throws
 * from the read and is a refusal from a change, in words the tab shows as they are.
 */

const LOST: PinsChangeAnswer = {
  ok: false,
  code: "unavailable",
  message: "The change could not be saved. Check the connection and try again.",
};

export async function listPinned(gateway: GatewayClient, sessionKey: string): Promise<PinsListAnswer> {
  const response = await gateway.request("pins.list", { sessionKey });
  const answer = response.ok ? readPinsListAnswer(response.payload) : null;
  if (!answer) throw new Error("The pinned items could not be read.");
  return answer;
}

async function change(gateway: GatewayClient, method: string, params: Record<string, unknown>): Promise<PinsChangeAnswer> {
  try {
    const response = await gateway.request(method, params);
    if (!response.ok) {
      // A request the runtime refused at its boundary says why; anything else is the connection.
      const said = response.error?.message;
      return said ? { ok: false, code: "invalid", message: said } : LOST;
    }
    return readPinsChangeAnswer(response.payload) ?? LOST;
  } catch {
    return LOST;
  }
}

/** Add a file, by its path in the chat's workspace, or a text, with optional reminders. */
export function addPinned(
  gateway: GatewayClient,
  sessionKey: string,
  kind: "file" | "text",
  value: string,
  triggers?: readonly PinnedTrigger[],
): Promise<PinsChangeAnswer> {
  return change(gateway, "pins.add", {
    sessionKey,
    kind,
    value,
    ...(triggers && triggers.length > 0 ? { triggers: [...triggers] } : {}),
  });
}

/** Update the reminders on an existing file, text or skill item. */
export function updatePinnedTriggers(
  gateway: GatewayClient,
  sessionKey: string,
  id: string,
  triggers: readonly PinnedTrigger[],
): Promise<PinsChangeAnswer> {
  return change(gateway, "pins.update", { sessionKey, id, triggers: [...triggers] });
}

/** Remove the item `id` names, whoever added it. */
export function removePinned(gateway: GatewayClient, sessionKey: string, id: string): Promise<PinsChangeAnswer> {
  return change(gateway, "pins.remove", { sessionKey, id });
}
