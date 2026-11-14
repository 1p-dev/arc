import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { readChatRowJudge } from "../../agents/routing/chat-row-routability.js";
import { resolveAgentProviderConnectedRefusal } from "../../agents/session-model-authority.js";
import { extractModelDirective } from "../../auto-reply/model.js";
import { loadConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isPublicChat } from "../../sessions/public-chat.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";
import { callGateway } from "../call.js";
import { harnessOwnsChat } from "../harness-chat-ownership.js";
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
 * The pin is `sessions.patch` as the operator's picker makes it. A harness is
 * not the operator, so three checks the picker has not are made here first: a
 * model the catalogue carries, a provider with an account, and a model the one
 * rule lets run without asking (allowed, or automatic for chat:
 * routing/chat-row-routability.ts). A model blocked, or one on an account kept
 * out of chat, is the operator's to pin, from the model picker; the harness is
 * told so rather than left to spend on it. The first two tell a harness the
 * model it named does not exist rather than leave it a pin every run after it
 * would set aside.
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
};

/** The real deps: the operator's own pin path, and the instance's accounts. */
export function createHarnessModelDeps(loadModelCatalog: HarnessModelDeps["loadModelCatalog"]): HarnessModelDeps {
  return {
    loadModelCatalog,
    patchModel: async (sessionKey, model) =>
      await callGateway<{ modelRefused?: { message?: string } } | undefined>({
        method: "sessions.patch",
        params: { key: sessionKey, model },
        timeoutMs: 10_000,
      }),
    providerConnected: (provider, model) =>
      resolveAgentProviderConnectedRefusal({
        cfg: loadConfig(),
        store: ensureAuthProfileStore(),
        provider,
        model,
      }) === null,
    routable: (provider, model) => readChatRowJudge()({ provider, model }).routable,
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
    if (!deps.routable(found.provider, found.id)) {
      return refused(
        `Model not changed: ${ref} is used only when the operator picks it, so only the operator can pin it, from the model picker.`,
      );
    }
    const patched = await deps.patchModel(chat.sessionKey, ref);
    if (patched?.modelRefused) {
      // `sessions.patch` wrote its own `model-refused` line for this.
      return refused(patched.modelRefused.message ?? REFUSAL_TEXT.not_applied, true);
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
