/**
 * A phone line as the operator sees it. The `phone_line` tool's `list` and
 * the admin page's `phoneLine.list` (admin-methods.ts) both hand back this one
 * projection, so the two can never drift: references and a masked key prefix,
 * never a secret value.
 */
import { listRecipeActions } from "./control.js";
import {
  DEFAULT_PHONE_LINE_CALLER_CHATS,
  needsReregistration,
  type PhoneLineRecord,
  REREGISTER_MESSAGE,
} from "./line-store.js";

export type PhoneLineUrls = { modelUrl: string; webhookUrl: string };

/** The line's facts, its vault references and its URLs when the instance has a public address. */
export function describePhoneLine(line: PhoneLineRecord, urls: PhoneLineUrls | undefined): Record<string, unknown> {
  return {
    lineId: line.lineId,
    agentId: line.agentId,
    ...(line.name ? { name: line.name } : {}),
    provider: line.provider,
    mode: line.mode,
    numbers: line.numbers,
    operatorNumbers: line.operatorNumbers,
    keyPrefix: `${line.keyPrefix}…`,
    ...(needsReregistration(line)
      ? { status: "re-register", reason: REREGISTER_MESSAGE }
      : {
          status: "ready",
          keyRef: `vault:{${line.keyVaultItemId}}`,
          webhookSecretRef: `vault:{${line.webhookSecretVaultItemId}}`,
        }),
    controlActions: listRecipeActions(line.control),
    ...(line.flushToken ? { flushToken: line.flushToken } : {}),
    callerChats: line.callerChats ?? DEFAULT_PHONE_LINE_CALLER_CHATS,
    bindings: line.bindings ?? [],
    ...(urls ? { modelUrl: urls.modelUrl, webhookUrl: urls.webhookUrl } : {}),
    createdAt: new Date(line.createdAt).toISOString(),
  };
}
