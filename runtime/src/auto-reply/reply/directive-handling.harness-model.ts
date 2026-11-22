/**
 * `/model` typed in a chat on a coding harness. A command bypasses the harness and reaches Arc's command layer
 * (`dispatch-acp.ts` `shouldBypassAcpDispatchForCommand`), where the ordinary `/model` would pin the chat by Arc's
 * routing and leave the harness on its model. Here it takes the picker's path instead: `/model <provider/model>` is
 * checked against the chat's list (`harnessChatModels`) and written by the one write of a harness chat's model
 * (`agents/harness-chat-model/write.ts`), under the store's lock, so the session takes it at its next turn; `/model`
 * alone says what the chat runs and may use. Anything else, and any chat not on a harness, is left to the ordinary
 * handling.
 */

import { harnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import { writeHarnessChatModel } from "../../agents/harness-chat-model/write.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { mutateSessionStoreEntry, type SessionEntry } from "../../config/sessions.js";
import type { ReplyPayload } from "../types.js";

export type HarnessModelDirectiveDeps = {
  readModels: typeof harnessChatModels;
  mutateEntry: typeof mutateSessionStoreEntry;
};

const DEFAULT_DEPS: HarnessModelDirectiveDeps = {
  readModels: harnessChatModels,
  mutateEntry: mutateSessionStoreEntry,
};

export async function maybeHandleHarnessModelDirective(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    sessionEntry: SessionEntry | undefined;
    sessionStore: Record<string, SessionEntry>;
    storePath?: string;
    directives: { hasModelDirective: boolean; rawModelDirective?: string };
  },
  deps: HarnessModelDirectiveDeps = DEFAULT_DEPS,
): Promise<ReplyPayload | undefined> {
  const { directives, sessionEntry, sessionKey } = params;
  if (!directives.hasModelDirective || !sessionEntry?.acp) {
    return undefined;
  }
  const models = await deps.readModels({ cfg: params.cfg, sessionKey, entry: sessionEntry });
  if (!models) {
    return undefined;
  }
  const name = harnessDefinitionOf(models.harness)?.displayName ?? models.harness;
  const raw = directives.rawModelDirective?.trim();
  if (!raw) {
    const runs = models.running ?? models.agentDefault;
    const list = models.models.length > 0 ? models.models.join(", ") : "any model it is given";
    return { text: `${runs ? `This chat on ${name} runs ${runs}. ` : ""}It can use: ${list}.` };
  }
  // What the write under the lock decided, read once it returns.
  const decided: { outcome?: ReturnType<typeof writeHarnessChatModel> } = {};
  const write = (current: SessionEntry | undefined) => {
    if (!current?.acp) {
      return undefined;
    }
    const next = { ...current };
    decided.outcome = writeHarnessChatModel({ next, models, model: raw });
    return decided.outcome.kind === "applied" ? next : undefined;
  };
  const written = params.storePath
    ? await deps.mutateEntry({ storePath: params.storePath, sessionKey, mutate: write })
    : write(sessionEntry);
  const result = decided.outcome;
  if (!result) {
    return { text: `Model not changed: this chat on ${name} has no session to change.` };
  }
  if (result.kind === "refused") {
    return { text: result.message };
  }
  if (written) {
    // The turn's own copy of the row, which the rest of this message's handling reads and writes, made the row written.
    const copy = sessionEntry as Record<string, unknown>;
    for (const key of Object.keys(copy)) {
      if (!Object.hasOwn(written, key)) {
        Reflect.deleteProperty(copy, key);
      }
    }
    Object.assign(sessionEntry, written);
    params.sessionStore[sessionKey] = sessionEntry;
  }
  return { text: `Model set to ${result.ref ?? raw} for this chat on ${name}: it takes it from its next turn.` };
}
