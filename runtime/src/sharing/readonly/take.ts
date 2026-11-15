/**
 * Taking a read-only copy's snapshot: read the chat as the page reads it,
 * decide what the copy holds (`snapshot-build.ts`), mask every text with the
 * runtime's stored-secret mask, copy its files into the snapshot's own folder,
 * and put the whole snapshot in place in one rename.
 *
 * The stored-secret mask is the tool results' (`agents/tool-result-mask`):
 * every exact value the vault and the gateway's credential environment hold,
 * replaced with `[masked]`. A copy has no way back from it, by design: no
 * `tool_result_unmask` hint is written. Tool inputs and outputs are also put
 * through the log redaction's token shapes, since a reader of a copy needs
 * no key a command printed.
 */

import { maskableSecrets } from "../../agents/tool-result-mask/secrets.js";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { getChat } from "../../chat-catalog/store.js";
import { getOperatorIdentity, readOperatorTeamChatDisplay } from "../../flowdown/runtime/operator-card.js";
import { chatDisplayFacts } from "../../gateway/chat-display-facts.js";
import { stripEnvelopeFromMessages } from "../../gateway/chat-sanitize.js";
import { readSessionMessagesAsync } from "../../gateway/session-utils.fs.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { externalSenderLabel } from "../../sessions/chat-row-speaker.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import { shareAgentName } from "../self-profile.js";
import type { ShareRefusal } from "../types.js";
import { readonlyFileId } from "./file-id.js";
import { admitReadonlyFiles, panelFilePicks } from "./files.js";
import { buildReadonlyItems, readonlyAgentMessagesOf } from "./snapshot-build.js";
import { chatAgentAccess, stageReadonlyFiles } from "./snapshot-media.js";
import {
  commitReadonlyStage,
  discardReadonlyStage,
  openReadonlyStage,
  writeReadonlyStageSnapshot,
} from "./snapshot-store.js";
import {
  READONLY_SNAPSHOT_MAX_BYTES,
  type ReadonlyAgentMessages,
  type ReadonlyFilePick,
  type ReadonlyOperatorLabel,
  type ReadonlySnapshot,
} from "./types.js";

export type TakeReadonlyInput = {
  localId: string;
  sessionKey: string;
  agentId: string;
  includeToolDetails: boolean;
  operatorLabel: ReadonlyOperatorLabel;
  /** The page's title when the operator approved one on a card; otherwise the chat's title. */
  title?: string;
  /** Live: the page follows the chat, and says so. */
  live?: boolean;
  /** Offer files for preview: these picks, or the chat's file tabs when null. */
  includeFiles?: boolean;
  files?: readonly ReadonlyFilePick[] | null;
  now: number;
};

export type TakeReadonlyDeps = {
  readMessages: (sessionKey: string) => Promise<unknown[] | null>;
  secretValues: () => Promise<readonly string[]>;
  /** How this chat draws messages between agents. */
  agentMessages: (sessionKey: string) => ReadonlyAgentMessages;
  operatorName: () => string;
  agentName: (agentId: string) => string;
  chatTitle: (sessionKey: string) => string | null;
  workspaceRoot?: (workspaceId: string) => Promise<string | null>;
  /** Throws when the copied chat's agent may not use an upload; the check `chat.send` makes by default. */
  access?: (ref: { workspaceId: string; path: string }) => Promise<void>;
  /** The chat's file tabs now, for "Include files" with no picks. */
  panelFiles?: (sessionKey: string, now: number) => ReadonlyFilePick[];
  /** The files share's admission of a picked file. */
  admitFiles?: (
    picks: readonly ReadonlyFilePick[],
    caller: { agentId: string; sessionKey: string },
  ) => Promise<ReadonlyFilePick[]>;
};

/** The chat as the page reads it: its messages with their envelopes stripped, or null when it has none yet. */
export async function readChatMessages(sessionKey: string): Promise<unknown[] | null> {
  const { storePath, entry } = loadSessionEntry(sessionKey);
  if (!entry?.sessionId) {
    return null;
  }
  return stripEnvelopeFromMessages(await readSessionMessagesAsync(entry.sessionId, storePath, entry.sessionFile));
}

/** The chat's own Show, Compact or Hide, read off its session entry, else the operator's for every chat. */
function chatAgentMessages(sessionKey: string): ReadonlyAgentMessages {
  return readonlyAgentMessagesOf(
    chatDisplayFacts(sessionKey, loadSessionEntry(sessionKey).entry),
    readOperatorTeamChatDisplay,
  );
}

/** The stored secrets' exact values, which every text in a copy is masked with. */
export async function readonlySecretValues(): Promise<readonly string[]> {
  return (await maskableSecrets()).map((secret) => secret.value);
}

const DEFAULT_DEPS: TakeReadonlyDeps = {
  readMessages: readChatMessages,
  secretValues: readonlySecretValues,
  agentMessages: chatAgentMessages,
  operatorName: () => getOperatorIdentity().displayName,
  agentName: shareAgentName,
  chatTitle: (sessionKey) => getChat(sessionKey)?.title?.trim() || null,
};

/** The mask every text in a copy goes through: each stored secret's exact value, longest first. */
export function readonlyMask(values: readonly string[]): (text: string) => string {
  return (text) => (text ? scrubExactValues(text, values, MASKED_VALUE).text : text);
}

function operatorNameFor(input: TakeReadonlyInput, deps: TakeReadonlyDeps): string {
  if (input.operatorLabel === "operator") {
    return "Operator";
  }
  // A chat on a channel is somebody else's words on the operator's side (`chat-row-speaker.ts`).
  const external = externalSenderLabel(input.sessionKey);
  return external ? `${external[0]?.toUpperCase() ?? ""}${external.slice(1)}` : deps.operatorName();
}

export type TakenReadonly = { takenAt: number; messages: number; title: string };

/** Take the copy's snapshot now and put it in place, or refuse with nothing changed. */
export async function takeReadonlySnapshot(
  input: TakeReadonlyInput,
  deps: TakeReadonlyDeps = DEFAULT_DEPS,
): Promise<{ ok: true; taken: TakenReadonly } | ShareRefusal> {
  const messages = await deps.readMessages(input.sessionKey);
  if (!messages) {
    return { ok: false, code: "share_not_found", message: "That chat has nothing to copy yet." };
  }
  const mask = readonlyMask(await deps.secretValues());
  const agentName = deps.agentName(input.agentId);
  const agentMessages = deps.agentMessages(input.sessionKey);
  // In a chat on a channel the "operator" rows are an outside sender's: their attachment markers are text, never files.
  const honorAttachments = externalSenderLabel(input.sessionKey) === undefined;
  const built = buildReadonlyItems(
    messages,
    { includeToolDetails: input.includeToolDetails, agentMessages, agentName, honorAttachments },
    { mask, maskDetail: (text) => redactSensitiveText(text, { mode: "tools" }), agentNameOf: deps.agentName },
  );
  const title = mask(input.title?.trim() || deps.chatTitle(input.sessionKey) || `Chat with ${agentName}`).slice(0, 200);
  // "Include files": each picked file, admitted as a files share admits one, after the messages' own files.
  const shared: number[] = [];
  if (input.includeFiles) {
    const picks = input.files ?? (deps.panelFiles ?? panelFilePicks)(input.sessionKey, input.now);
    const admitted = await (deps.admitFiles ?? admitReadonlyFiles)(picks, {
      agentId: input.agentId,
      sessionKey: input.sessionKey,
    });
    for (const pick of admitted) {
      const name = pick.path.split("/").filter(Boolean).at(-1) ?? pick.path;
      shared.push(built.files.length);
      built.files.push({
        kind: "ref",
        ref: { workspaceId: pick.workspaceId, path: pick.path, fileName: name, mimeType: "", size: 0 },
        name: mask(name),
      });
    }
  }
  const { stage, filesDir } = await openReadonlyStage(input.localId);
  try {
    const files = await stageReadonlyFiles(
      stage,
      filesDir,
      built.files,
      mask,
      (request) => readonlyFileId(input.localId, request),
      {
        ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
        access: deps.access ?? chatAgentAccess(input.agentId, input.sessionKey),
      },
    );
    const snapshot: ReadonlySnapshot = {
      v: 1,
      title,
      takenAt: input.now,
      operatorName: mask(operatorNameFor(input, deps)),
      agentName: mask(agentName),
      includeToolDetails: input.includeToolDetails,
      agentMessages,
      items: built.items,
      files,
      live: input.live === true,
      shared,
      filesDir,
    };
    const bytes = await writeReadonlyStageSnapshot(stage, snapshot);
    if (bytes > READONLY_SNAPSHOT_MAX_BYTES) {
      await discardReadonlyStage(stage);
      return { ok: false, code: "too_large", message: "This chat is too long to copy." };
    }
    await commitReadonlyStage(input.localId, stage);
    return { ok: true, taken: { takenAt: input.now, messages: built.items.length, title } };
  } catch (error) {
    await discardReadonlyStage(stage);
    throw error;
  }
}
