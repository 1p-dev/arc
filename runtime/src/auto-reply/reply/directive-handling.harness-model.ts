/**
 * `/model` typed in a chat on a coding harness, on either door: a command bypasses the harness and reaches Arc's
 * command layer (`dispatch-acp.ts` `shouldBypassAcpDispatchForCommand`, then `handleDirectiveOnly`), and the `agent`
 * RPC answers a directive-only message itself (`commands/agent.ts`). There the ordinary `/model` would pin the chat by
 * Arc's routing and leave the harness on its model. Here it takes the picker's path instead: `/model <provider/model>`
 * is checked against the chat's list (`harnessChatModels`), read inside the store's lock with the row it changes, and
 * written by the one write of a harness chat's model (`agents/harness-chat-model/write.ts`), so the session takes it at
 * its next turn. A message an agent sent (`initiatedBy: "agent"`) meets the operator's rules on models kept out of
 * automatic use there too. `/model` alone says what the chat runs and may use, by the list's own refs. Anything else,
 * and any chat not on a harness, is left to the ordinary handling.
 */

import { harnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import { type HarnessChatModelWrite, writeHarnessChatModel } from "../../agents/harness-chat-model/write.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { updateSessionStoreKeys } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ReplyPayload } from "../types.js";

export type HarnessModelDirectiveDeps = {
  readModels: typeof harnessChatModels;
  updateKeys: typeof updateSessionStoreKeys;
};

const DEFAULT_DEPS: HarnessModelDirectiveDeps = {
  readModels: harnessChatModels,
  // Loaded when a harness chat's `/model` is written, through its runtime boundary.
  updateKeys: (async (params) =>
    await (await import("./directive-handling.harness-model.runtime.js")).updateSessionStoreKeys(
      params,
    )) as typeof updateSessionStoreKeys,
};

/** The row's key as the store holds it, among the keys the update loaded for this chat. */
function storedKeyOf(store: Record<string, SessionEntry>, sessionKey: string): string | undefined {
  const wanted = sessionKey.trim().toLowerCase();
  return Object.keys(store).find((key) => key.toLowerCase() === wanted);
}

function harnessNameOf(harness: string | undefined): string {
  return harnessDefinitionOf(harness)?.displayName ?? harness ?? "its harness";
}

/** The turn's own copy of the row made the row written, so nothing later in the message's handling writes the old one. */
function adoptWritten(copy: SessionEntry, written: SessionEntry): void {
  const fields = copy as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(written, key)) {
      Reflect.deleteProperty(fields, key);
    }
  }
  Object.assign(copy, written);
}

export async function maybeHandleHarnessModelDirective(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    sessionEntry: SessionEntry | undefined;
    sessionStore: Record<string, SessionEntry>;
    storePath?: string;
    directives: { hasModelDirective: boolean; rawModelDirective?: string };
    /** Set when the message is an agent's, not the operator's own. */
    initiatedBy?: "agent";
  },
  deps: HarnessModelDirectiveDeps = DEFAULT_DEPS,
): Promise<ReplyPayload | undefined> {
  const { cfg, directives, sessionEntry, sessionKey } = params;
  if (!directives.hasModelDirective || !sessionEntry?.acp) {
    return undefined;
  }
  const raw = directives.rawModelDirective?.trim();
  if (!raw) {
    const models = await deps.readModels({ cfg, sessionKey, entry: sessionEntry });
    if (!models) {
      return undefined;
    }
    const name = harnessNameOf(models.harness);
    const runs = models.running ?? models.agentDefault;
    const list = models.models.length > 0 ? models.models.join(", ") : "none that can be read now";
    return { text: `${runs ? `This chat on ${name} runs ${runs}. ` : ""}It can use: ${list}.` };
  }
  if (!params.storePath) {
    return { text: `Model not changed: this chat on ${harnessNameOf(sessionEntry.acp.agent)} has no session store.` };
  }
  // Read and written under one lock: a narrowing of the agent's list in between is not missed.
  const decided = await deps.updateKeys({
    storePath: params.storePath,
    caller: "auto-reply:harness-model-directive",
    sessionKeys: [sessionKey],
    mutate: async (store): Promise<{ outcome?: HarnessChatModelWrite; written?: SessionEntry; harness?: string }> => {
      const storedKey = storedKeyOf(store, sessionKey);
      const existing = storedKey ? store[storedKey] : undefined;
      if (!storedKey || !existing?.acp) {
        return {};
      }
      const models = await deps.readModels({ cfg, sessionKey, entry: existing });
      if (!models) {
        return {};
      }
      const next = { ...existing };
      const outcome = writeHarnessChatModel({
        next,
        models,
        model: raw,
        ...(params.initiatedBy ? { initiatedBy: params.initiatedBy } : {}),
      });
      if (outcome.kind === "applied") {
        store[storedKey] = next;
        return { outcome, written: next, harness: models.harness };
      }
      return { outcome, harness: models.harness };
    },
  });
  const name = harnessNameOf(decided.harness ?? sessionEntry.acp.agent);
  const outcome = decided.outcome;
  if (!outcome) {
    return { text: `Model not changed: this chat on ${name} has no session to change.` };
  }
  if (outcome.kind === "refused") {
    return { text: outcome.message };
  }
  if (outcome.kind === "pin-refused") {
    return { text: outcome.refusal.message };
  }
  if (decided.written) {
    adoptWritten(sessionEntry, decided.written);
    params.sessionStore[sessionKey] = sessionEntry;
  }
  return { text: `Model set to ${outcome.ref ?? raw} for this chat on ${name}: it takes it from its next turn.` };
}
