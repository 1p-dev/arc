/**
 * `/model` and `/think` typed in a chat on a coding harness, on either door: a command bypasses the harness and reaches Arc's
 * command layer (`dispatch-acp.ts` `shouldBypassAcpDispatchForCommand`, then `handleDirectiveOnly`), and the `agent`
 * RPC answers a directive-only message itself (`commands/agent.ts`). There the ordinary `/model` and `/think` would
 * set Arc's own pin and thinking level and leave the harness as it was. Here they take the picker's path instead:
 * `/model <provider/model>` is checked against the chat's list (`harnessChatModels`) and `/think <level>` against the
 * levels its model takes, read inside the store's lock with the row they change, and written by the one write of a
 * harness chat's model and effort (`agents/harness-chat-model/write.ts`), so the session takes them at its next turn.
 * A message an agent sent (`initiatedBy: "agent"`) meets the operator's rules on models kept out of automatic use
 * there too. `/model` or `/think` alone says what the chat runs and may use, by the list's own names. A `/model` that
 * names an account (`<provider/model>@<account>`) is refused before anything is read or written, a `/think` beside it
 * included: a harness chat's accounts come from its pool, or from the harness's own sign-in. Anything else, and any
 * chat not on a harness, is left to the ordinary handling.
 */

import { type HarnessChatModels, harnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import { type HarnessChatModelWrite, writeHarnessChatModel } from "../../agents/harness-chat-model/write.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { updateSessionStoreKeys } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ReplyPayload } from "../types.js";
import { harnessAccountRefusal, harnessNameOf } from "./harness-account-refusal.js";

export type HarnessModelDirectiveDeps = {
  readModels: typeof harnessChatModels;
  updateKeys: typeof updateSessionStoreKeys;
};

const DEFAULT_DEPS: HarnessModelDirectiveDeps = {
  readModels: harnessChatModels,
  // Loaded when a harness chat's `/model` is written, through its runtime boundary.
  updateKeys: (async (params) =>
    await (
      await import("./directive-handling.harness-model.runtime.js")
    ).updateSessionStoreKeys(params)) as typeof updateSessionStoreKeys,
};

/** The row's key as the store holds it, among the keys the update loaded for this chat. */
function storedKeyOf(store: Record<string, SessionEntry>, sessionKey: string): string | undefined {
  const wanted = sessionKey.trim().toLowerCase();
  return Object.keys(store).find((key) => key.toLowerCase() === wanted);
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
    directives: {
      hasModelDirective: boolean;
      rawModelDirective?: string;
      /** The account written after the model (`<provider/model>@<account>`), split off by `extractModelDirective`. */
      rawModelProfile?: string;
      hasThinkDirective?: boolean;
      rawThinkLevel?: string;
    };
    /** Set when the message is an agent's, not the operator's own. */
    initiatedBy?: "agent";
  },
  deps: HarnessModelDirectiveDeps = DEFAULT_DEPS,
): Promise<ReplyPayload | undefined> {
  const { cfg, directives, sessionEntry, sessionKey } = params;
  const hasThink = directives.hasThinkDirective === true;
  if ((!directives.hasModelDirective && !hasThink) || !sessionEntry?.acp) {
    return undefined;
  }
  const raw = directives.hasModelDirective ? directives.rawModelDirective?.trim() : undefined;
  const level = hasThink ? directives.rawThinkLevel?.trim().toLowerCase() : undefined;
  if (raw && directives.rawModelProfile?.trim()) {
    return { text: harnessAccountRefusal(sessionEntry.acp.agent, `/model ${raw}`) };
  }
  if (!raw && !level) {
    const models = await deps.readModels({ cfg, sessionKey, entry: sessionEntry });
    return models ? { text: describeHarnessChat(models) } : undefined;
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
        ...(raw ? { model: raw } : {}),
        ...(level ? { effort: level } : {}),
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
  const model = outcome.ref ?? raw;
  const effort = outcome.effort ?? level;
  const set =
    raw && level
      ? `Model set to ${model} and effort to ${effort}`
      : raw
        ? `Model set to ${model}`
        : `Effort set to ${effort}`;
  return { text: `${set} for this chat on ${name}: it takes ${raw && level ? "them" : "it"} from its next turn.` };
}

/** What a harness chat runs and may use, for `/model` or `/think` alone. */
function describeHarnessChat(models: HarnessChatModels): string {
  const name = harnessNameOf(models.harness);
  const runs = models.running ?? models.agentDefault;
  const list = models.models.length > 0 ? models.models.join(", ") : "none that can be read now";
  const lines = [
    models.modelFixed
      ? `${runs ? `This chat on ${name} runs ${runs}. ` : ""}${name} keeps that model for the whole session: start a new chat to use another.`
      : `${runs ? `This chat on ${name} runs ${runs}. ` : ""}It can use: ${list}.`,
  ];
  if (models.efforts) {
    const levels = models.effortLevels ?? [];
    lines.push(
      levels.length > 0
        ? `${models.effort ? `It runs at ${models.effort} effort. ` : ""}Its effort levels: ${levels.join(", ")}.`
        : "Its model takes no effort setting here.",
    );
  }
  return lines.join("\n");
}
