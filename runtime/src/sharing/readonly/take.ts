/**
 * Taking a read-only copy's snapshot: read the chat as the page reads it,
 * decide what the copy holds (`snapshot-build.ts`), mask every text with the
 * runtime's stored-secret mask, copy its files into the snapshot's own folder,
 * and put the whole snapshot in place in one rename.
 *
 * The stored-secret mask is the tool results' (`agents/tool-result-mask`):
 * every exact value the vault and the gateway's credential environment hold,
 * replaced with `[masked]`. A copy has no way back from it, by design: no
 * `tool_result_unmask` hint is written. A copy holds no tool step at all.
 */

import { maskableSecrets } from "../../agents/tool-result-mask/secrets.js";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { getChat } from "../../chat-catalog/store.js";
import { getOperatorIdentity, readOperatorTeamChatDisplay } from "../../flowdown/runtime/operator-card.js";
import { chatDisplayFacts } from "../../gateway/chat-display-facts.js";
import { stripEnvelopeFromMessages } from "../../gateway/chat-sanitize.js";
import { readSessionMessagesAsync } from "../../gateway/session-utils.fs.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { externalSenderLabel } from "../../sessions/chat-row-speaker.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import type { admitShareDocument } from "../documents.js";
import { shareAgentName } from "../self-profile.js";
import type { ShareRefusal } from "../types.js";
import { readonlyFileId, readonlyRefId } from "./file-id.js";
import { admitReadonlyFilesWithAliases, linkedFilePicks, panelFilePicks } from "./files.js";
import { maskPdfBytes } from "./pdf.js";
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
  type ReadonlyOfferedFile,
  type ReadonlyOperatorLabel,
  type ReadonlySnapshot,
} from "./types.js";

export type TakeReadonlyInput = {
  localId: string;
  sessionKey: string;
  agentId: string;
  operatorLabel: ReadonlyOperatorLabel;
  /** The page's title when the operator approved one on a card; otherwise the chat's title. */
  title?: string;
  /** Live: the page follows the chat, and says so. */
  live?: boolean;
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
  /** The chat's file tabs now: the first of the files the copy offers. */
  panelFiles?: (sessionKey: string, now: number) => ReadonlyFilePick[];
  /** The files share's admission of each file the copy would offer. */
  admitFiles?: (
    picks: readonly ReadonlyFilePick[],
    caller: { agentId: string; sessionKey: string },
  ) => Promise<ReadonlyFilePick[]>;
  /** Single-file admission used by default when `admitFiles` is not overridden. */
  admitDocument?: typeof admitShareDocument;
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

/** Each workspace file once, in the order first named. */
function uniquePicks(picks: readonly ReadonlyFilePick[]): ReadonlyFilePick[] {
  const seen = new Set<string>();
  return picks.filter((pick) => {
    const where = `${pick.workspaceId}\u0000${pick.path}`;
    if (seen.has(where)) {
      return false;
    }
    seen.add(where);
    return true;
  });
}

export type CarriedReadonlyFileId = {
  from: string;
  to: string;
  /** True only when another file in the snapshot still uses `from` as its address. */
  keepFrom: boolean;
};

export type TakenReadonly = {
  takenAt: number;
  messages: number;
  title: string;
  /** The files the snapshot offers, by id and name, for the dialog's list. */
  offered: ReadonlyOfferedFile[];
  /** As-given to canonical id pairs from this take, so retakes carry saved exclusions forward. */
  carriedFileIds: CarriedReadonlyFileId[];
};

/** Take the copy's snapshot now and put it in place, or refuse with nothing changed. */
export async function takeReadonlySnapshot(
  input: TakeReadonlyInput,
  deps: TakeReadonlyDeps = DEFAULT_DEPS,
): Promise<{ ok: true; taken: TakenReadonly } | ShareRefusal> {
  const messages = await deps.readMessages(input.sessionKey);
  if (!messages) {
    return { ok: false, code: "share_not_found", message: "That chat has nothing to copy yet." };
  }
  const secrets = await deps.secretValues();
  const mask = readonlyMask(secrets);
  const agentName = deps.agentName(input.agentId);
  const agentMessages = deps.agentMessages(input.sessionKey);
  // In a chat on a channel the "operator" rows are an outside sender's: their attachment markers are text, never files.
  const honorAttachments = externalSenderLabel(input.sessionKey) === undefined;
  const built = buildReadonlyItems(
    messages,
    { agentMessages, agentName, honorAttachments },
    { mask, agentNameOf: deps.agentName },
  );
  const title = mask(input.title?.trim() || deps.chatTitle(input.sessionKey) || `Chat with ${agentName}`).slice(0, 200);
  // The chat's shared files: its file tabs, then the files the agent links, each admitted as a files
  // share admits one, after the messages' own files. Which of them the operator does not share is the
  // route's to apply at each request (`excluded`), never the snapshot's.
  const shared: number[] = [];
  const picks = uniquePicks([
    ...(deps.panelFiles ?? panelFilePicks)(input.sessionKey, input.now),
    ...linkedFilePicks(messages),
  ]);
  const { admitted, aliases } = deps.admitFiles
    ? {
        admitted: await deps.admitFiles(picks, {
          agentId: input.agentId,
          sessionKey: input.sessionKey,
        }),
        aliases: [],
      }
    : await admitReadonlyFilesWithAliases(
        picks,
        {
          agentId: input.agentId,
          sessionKey: input.sessionKey,
        },
        deps.admitDocument,
      );
  // A file open in a tab and linked in a reply is one file, offered once.
  for (const pick of uniquePicks(admitted)) {
    const name = pick.path.split("/").filter(Boolean).at(-1) ?? pick.path;
    shared.push(built.files.length);
    built.files.push({
      kind: "ref",
      ref: { workspaceId: pick.workspaceId, path: pick.path, fileName: name, mimeType: "", size: 0 },
      name: mask(name),
    });
  }
  const { stage, filesDir } = await openReadonlyStage(input.localId);
  try {
    const files = await stageReadonlyFiles(
      stage,
      filesDir,
      built.files,
      { text: mask, pdf: (bytes) => maskPdfBytes(bytes, secrets) },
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
    const offered = shared.flatMap((index) => {
      const file = files[index];
      return file && !file.left && file.id ? [{ id: file.id, name: file.name }] : [];
    });
    const stagedIds = new Set(files.flatMap((file) => (file.id ? [file.id] : [])));
    const carriedFileIds: CarriedReadonlyFileId[] = [];
    const seenCarried = new Set<string>();
    for (const { from, to } of aliases) {
      const fromId = readonlyRefId(input.localId, from);
      const toId = readonlyRefId(input.localId, to);
      const pair = `${fromId}\u0000${toId}`;
      if (fromId !== toId && !seenCarried.has(pair)) {
        seenCarried.add(pair);
        carriedFileIds.push({ from: fromId, to: toId, keepFrom: stagedIds.has(fromId) });
      }
    }
    return {
      ok: true,
      taken: { takenAt: input.now, messages: built.items.length, title, offered, carriedFileIds },
    };
  } catch (error) {
    await discardReadonlyStage(stage);
    throw error;
  }
}
