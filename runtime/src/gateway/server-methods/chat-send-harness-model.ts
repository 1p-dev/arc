import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { knownCanBill } from "../../agents/availability/known-can-bill.js";
import { modelKey } from "../../agents/model-key.js";
import { readChatRowJudge } from "../../agents/routing/chat-row-routability.js";
import { hasModelPinGrant, readAgentsMayAskOutsideRouting, redeemModelPinGrant } from "../../agents/routing/store.js";
import { resolveAgentProviderConnectedRefusal } from "../../agents/session-model-authority.js";
import { AGENTS_MAY_ASK_SWITCH_NAME } from "../../agents/tools/routing-row-words.js";
import { extractModelDirective } from "../../auto-reply/model.js";
import { loadConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { raisePermissionRequest } from "../../permission-requests/registry.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isPublicChat } from "../../sessions/public-chat.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";
import { resolveLiveApiKeyById } from "../api-keys-store.js";
import { harnessOwnsChat } from "../harness-chat-ownership.js";
import { applyOperatorSessionPatch } from "../operator-session-patch.js";
import { loadSessionEntry } from "../session-utils.js";
import { appendSystemEntryInSessionLane } from "../system-entry.js";

/**
 * `/model` from a coding harness: the one directive a harness's message may
 * run, and only when the operator allowed it.
 *
 * A harness's words are text. Nothing on the harness door parses a command
 * (`chat-send-harness.ts`, `agent.ts`'s `textMayCommand`), and that stays true
 * for every directive but this one. A message that is ONLY `/model` or
 * `/model <provider/model>` is read here, before the door queues anything, and
 * it acts only when ALL of these hold:
 *
 *   1. the key carries `mcp.model`, which the operator ticks on the key and
 *      which is off by default;
 *   2. the chat is one the harness started or was given (`harnessOwnsChat`);
 *   3. the chat is not a public chat, and was not started by a stranger
 *      (`messageOrigin` is the operator's or unstamped).
 *
 * The pin is `sessions.patch` as the operator's picker makes it. Two checks the
 * picker has not are made here first: a model the catalogue carries, and a
 * provider with an account, so a harness is told the model it named does not
 * exist rather than left with a pin every run after it would set aside.
 *
 * A model outside routing (blocked, or on an account kept out of chat:
 * routing/chat-row-routability.ts) follows canon/agent-model-choice.ts. A key
 * with `mcp.owner` speaks with the operator's authority, so its `/model` is the
 * operator's pick and runs. Any other harness counts as an agent: while the
 * switch "Agents can ask to use models outside routing" is off it cannot pin
 * one, and the operator can pick it in the model picker; while it is on, the
 * operator is asked on the `model-pin` card in this chat, and the harness
 * sends `/model` again once they approve (their yes is one pin). A harness's
 * own words are never the operator's instruction, so it is never "told".
 *
 * ONE VISIBLE LINE answers it, in a chat the harness owns (a refusal about a
 * chat it does not own is told to the harness alone), a `harness-model` system entry drawn in the chat, and the
 * harness reads the same sentence in the tool's answer. The command is never
 * delivered to the agent, and no word the harness typed is echoed into the
 * line: a model is named only by the catalogue's own spelling, so the line is
 * the runtime's sentence and never the harness's text under a system label.
 */

export type HarnessModelCommand = { kind: "read" } | { kind: "set"; ref: string };

/**
 * The command a message is, when the whole message is one: `/model` or `/model
 * <ref>`, in the grammar the operator's own `/model` has. A `/model` inside
 * other text, or with words after it, is text.
 */
export function parseHarnessModelCommand(text: string): HarnessModelCommand | undefined {
  const parsed = extractModelDirective(text);
  if (!parsed.hasDirective || parsed.cleaned !== "") {
    return undefined;
  }
  if (!parsed.rawModel) {
    return { kind: "read" };
  }
  return { kind: "set", ref: parsed.rawProfile ? `${parsed.rawModel}@${parsed.rawProfile}` : parsed.rawModel };
}

export type HarnessModelRefusal =
  | "no_scope"
  | "public_chat"
  | "stranger_chat"
  | "not_your_chat"
  | "unknown_model"
  | "provider_not_connected"
  | "not_routable"
  | "not_applied";

const REFUSAL_TEXT: Record<Exclude<HarnessModelRefusal, "provider_not_connected" | "not_routable">, string> = {
  no_scope:
    "Model not changed: this key may not change a chat's model. The operator can allow it on Admin > API keys > MCP.",
  public_chat: "Model not changed: a model cannot be set this way in a public chat.",
  stranger_chat: "Model not changed: this chat did not start with the operator.",
  not_your_chat: "Model not changed: this key may change the model only of a chat it started or was given.",
  unknown_model:
    "Model not changed: that model is not in this instance's catalogue. Name it as provider/model, as a model list spells it.",
  not_applied: "Model not changed: the gateway could not apply it.",
};

/** What a harness's chat is, for the rule: the facts, read once by the caller. */
export type HarnessModelChat = {
  keyId: string;
  sessionKey: string;
  entry: Pick<
    SessionEntry,
    "startedBy" | "messageOrigin" | "operatorDeviceDenial" | "providerOverride" | "modelOverride"
  >;
  isPublic: boolean;
};

/**
 * Pure. Why a key's `/model` may not act on this chat, or undefined when it
 * may. The scope first, then the chat's origin, then whose chat it is.
 */
export function refuseHarnessModelCommand(params: {
  hasScope: boolean;
  chat: HarnessModelChat;
}): HarnessModelRefusal | undefined {
  const { chat } = params;
  if (!params.hasScope) {
    return "no_scope";
  }
  if (chat.isPublic) {
    return "public_chat";
  }
  // A chat a stranger's turn started is theirs (`sessions/message-origin.ts`,
  // read as every other reader reads a row, an older build's denial included).
  // An unstamped chat is the operator's or a harness's own. Today the row
  // stamps only helper chats, so whose chat it is (below) is the gate that
  // does the work, and this one holds if a stamp ever lands on a chat a
  // harness owns.
  const origin = originOfSessionRow(chat.sessionKey, chat.entry);
  if (origin !== undefined && origin !== "operator") {
    return "stranger_chat";
  }
  if (!harnessOwnsChat({ keyId: chat.keyId, sessionKey: chat.sessionKey, startedBy: chat.entry.startedBy })) {
    return "not_your_chat";
  }
  return undefined;
}

type CatalogRow = { provider: string; id: string };

/** The catalogue's own spelling of an exact `provider/model` reference, or undefined. */
function findCatalogModel(catalog: readonly CatalogRow[], ref: string): CatalogRow | undefined {
  const needle = ref.trim().toLowerCase();
  if (!needle.includes("/")) {
    return undefined;
  }
  return catalog.find((row) => `${row.provider}/${row.id}`.toLowerCase() === needle);
}

export type HarnessModelOutcome = {
  /** The one sentence the chat shows and the harness reads. */
  notice: string;
  /** The pin changed. */
  changed: boolean;
  /** `sessions.patch` already drew its own line for this refusal, so none is added. */
  lineDrawn: boolean;
  /**
   * The line may be drawn in the chat: the harness owns it. A refusal about a
   * chat that is not the harness's goes to the harness in the tool's answer
   * only, so a key never writes a runtime-styled line into a chat it does not own.
   */
  inChat: boolean;
};

export type HarnessModelDeps = {
  loadModelCatalog: () => Promise<readonly CatalogRow[]>;
  /** `sessions.patch` as the operator's picker makes it; its answer's `modelRefused` is a refusal that wrote its own line. */
  patchModel: (sessionKey: string, model: string) => Promise<{ modelRefused?: { message?: string } } | undefined>;
  providerConnected: (provider: string, model: string) => boolean;
  /** The one rule lets this model run without asking: allowed, or automatic for chat. */
  routable: (provider: string, model: string) => boolean;
  /** Whether an account behind the model can add to a bill; undefined when none is stored to tell by. */
  canBill: (provider: string, model: string) => boolean | undefined;
  /** The key carries `mcp.owner` right now: its `/model` is the operator's pick. */
  actsForOperator: (keyId: string) => boolean;
  /** The switch "Agents can ask to use models outside routing". */
  agentsMayAsk: () => boolean;
  /** The operator's yes to one pin of this model is waiting, and spending it. */
  hasGrant: (provider: string, model: string) => boolean;
  spendGrant: (provider: string, model: string) => boolean;
  /** Ask the operator on the `model-pin` card in this chat. */
  askOperator: (request: {
    sessionKey: string;
    provider: string;
    model: string;
    label: string;
  }) => Promise<{ ok: true } | { ok: false; reason: string }>;
};

/** The real deps: the operator's own pin path, and the instance's accounts. */
export function createHarnessModelDeps(loadModelCatalog: HarnessModelDeps["loadModelCatalog"]): HarnessModelDeps {
  return {
    loadModelCatalog,
    patchModel: async (sessionKey, model) => {
      const result = await applyOperatorSessionPatch({
        key: sessionKey,
        patch: { model },
        loadGatewayModelCatalog: async () =>
          (await loadModelCatalog()).map((row) => ({
            ...row,
            name: "name" in row && typeof row.name === "string" ? row.name : row.id,
          })),
      });
      if (!result.ok) {
        throw new Error(result.error.message);
      }
      return result.modelRefused ? { modelRefused: result.modelRefused } : {};
    },
    providerConnected: (provider, model) =>
      resolveAgentProviderConnectedRefusal({
        cfg: loadConfig(),
        store: ensureAuthProfileStore(),
        provider,
        model,
      }) === null,
    routable: (provider, model) => readChatRowJudge()({ provider, model }).routable,
    canBill: (provider, model) => knownCanBill("chat", { provider, model }),
    actsForOperator: (keyId) =>
      (resolveLiveApiKeyById(keyId)?.scopes as readonly string[] | undefined)?.includes("mcp.owner") === true,
    agentsMayAsk: () => readAgentsMayAskOutsideRouting(),
    hasGrant: (provider, model) => hasModelPinGrant(modelKey(provider, model)),
    spendGrant: (provider, model) => redeemModelPinGrant(modelKey(provider, model)),
    askOperator: async (request) => {
      const raised = await raisePermissionRequest({
        requesterId: resolveAgentIdFromSessionKey(request.sessionKey),
        change: { kind: "model-pin", provider: request.provider, model: request.model, label: request.label },
        reason: "The coding harness in this chat asked, with /model, to run it on this model.",
        sessionKey: request.sessionKey,
      });
      return raised.ok ? { ok: true } : { ok: false, reason: raised.reason };
    },
  };
}

/** The chat's facts for the rule, read at the moment it is needed. */
export function readHarnessModelChat(keyId: string, sessionKey: string): HarnessModelChat {
  const entry = loadSessionEntry(sessionKey).entry ?? {};
  return { keyId, sessionKey, entry, isPublic: isPublicChat(sessionKey) };
}

function currentModelNotice(entry: HarnessModelChat["entry"]): string {
  const pinned = entry.modelOverride?.trim();
  if (!pinned) {
    return "This chat has no pinned model: it follows the routing rules.";
  }
  const provider = entry.providerOverride?.trim();
  return `This chat's model is pinned to ${provider ? `${provider}/` : ""}${pinned}.`;
}

/**
 * Runs the command. Never throws: a failure is a refusal sentence, so the
 * door answers the harness in every case.
 */
export async function runHarnessModelCommand(params: {
  command: HarnessModelCommand;
  hasScope: boolean;
  chat: HarnessModelChat;
  deps: HarnessModelDeps;
}): Promise<HarnessModelOutcome> {
  const { command, chat, deps } = params;
  const inChat = harnessOwnsChat({ keyId: chat.keyId, sessionKey: chat.sessionKey, startedBy: chat.entry.startedBy });
  const refused = (notice: string, lineDrawn = false): HarnessModelOutcome => ({
    notice,
    changed: false,
    lineDrawn,
    inChat,
  });

  const refusal = refuseHarnessModelCommand({ hasScope: params.hasScope, chat });
  if (refusal) {
    return refused(REFUSAL_TEXT[refusal as Exclude<HarnessModelRefusal, "provider_not_connected" | "not_routable">]);
  }
  if (command.kind === "read") {
    return { notice: currentModelNotice(chat.entry), changed: false, lineDrawn: false, inChat };
  }
  try {
    const found = findCatalogModel(await deps.loadModelCatalog(), command.ref);
    if (!found) {
      return refused(REFUSAL_TEXT.unknown_model);
    }
    const ref = `${found.provider}/${found.id}`;
    if (!deps.providerConnected(found.provider, found.id)) {
      return refused(`Model not changed: ${ref} belongs to a provider with no account connected on this instance.`);
    }
    // A model outside routing: the operator's pick when the key speaks for them, else an agent's choice.
    const outsideRouting = !deps.actsForOperator(chat.keyId) && !deps.routable(found.provider, found.id);
    // Bills are named only when an account can add to one, or when nothing tells.
    const onlyWhenPicked =
      outsideRouting && deps.canBill(found.provider, found.id) === false
        ? "is used only when picked"
        : "is used only when picked and may bill per use";
    if (outsideRouting) {
      if (!deps.agentsMayAsk()) {
        return refused(
          `Model not changed: ${ref} ${onlyWhenPicked}, and the operator has not allowed agents to ask for it ("${AGENTS_MAY_ASK_SWITCH_NAME}" is off), so only the operator can pin it, from the model picker.`,
        );
      }
      if (!deps.hasGrant(found.provider, found.id)) {
        const asked = await deps.askOperator({
          sessionKey: chat.sessionKey,
          provider: found.provider,
          model: found.id,
          label: found.id,
        });
        return refused(
          asked.ok
            ? `Model not changed yet: ${ref} ${onlyWhenPicked}, so the operator was asked on a card in this chat. Send /model ${ref} again once they approve.`
            : `Model not changed: ${ref} ${onlyWhenPicked}, and the operator could not be asked (${asked.reason}).`,
        );
      }
    }
    const patched = await deps.patchModel(chat.sessionKey, ref);
    if (patched?.modelRefused) {
      // `sessions.patch` wrote its own `model-refused` line for this.
      return refused(patched.modelRefused.message ?? REFUSAL_TEXT.not_applied, true);
    }
    if (outsideRouting) {
      // The operator's yes was for one pin: this one.
      deps.spendGrant(found.provider, found.id);
      return {
        notice: `Model set to ${ref} for this chat, as the operator approved. It ${onlyWhenPicked}.`,
        changed: true,
        lineDrawn: false,
        inChat,
      };
    }
    return { notice: `Model set to ${ref} for this chat.`, changed: true, lineDrawn: false, inChat };
  } catch {
    return refused(REFUSAL_TEXT.not_applied);
  }
}

/**
 * Draws the one line in the chat. Awaited when the chat is idle, so the
 * harness's cursor already covers it; left queued behind a running turn (the
 * entry waits in the chat's own lane), because waiting for it there is
 * waiting for a turn that may itself be waiting on this answer.
 */
export async function drawHarnessModelNotice(params: {
  sessionKey: string;
  outcome: HarnessModelOutcome;
  idempotencyKey: string;
  chatBusy: boolean;
  log?: { warn: (message: string) => void };
}): Promise<void> {
  if (params.outcome.lineDrawn || !params.outcome.inChat) {
    return;
  }
  const writing = appendSystemEntryInSessionLane({
    sessionKey: params.sessionKey,
    type: "harness-model",
    severity: params.outcome.changed ? "info" : "warn",
    text: params.outcome.notice,
    data: { changed: params.outcome.changed },
    idempotencyKey: params.idempotencyKey,
  });
  const report = (error: string) =>
    params.log?.warn(`evt=mcp_model_notice_not_drawn session=${params.sessionKey} error=${JSON.stringify(error)}`);
  const settled = writing.then(
    (written) => {
      if (!written.ok) {
        report(written.error ?? "unknown error");
      }
    },
    (error: unknown) => report(error instanceof Error ? error.message : String(error)),
  );
  if (!params.chatBusy) {
    await settled;
  }
}
