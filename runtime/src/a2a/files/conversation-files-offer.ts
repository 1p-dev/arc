/**
 * The attach path: files somebody here attached, turned into ONE offered set.
 *
 * STRUCTURE, NEVER PROSE. Files already travel inside this instance as
 * workspace references, in two shapes that each have one owner:
 *
 *   a PERSON's message carries a `<chat-attachments>` manifest
 *   (`sessions/chat-attachment-manifest-codec.ts`), which `chat.send`'s remote
 *   branch lifts out before anything crosses. The manifest never reaches the
 *   peer;
 *
 *   anybody's OWN words may name files as `workspace://<id>/<path>` links,
 *   which is how an agent attaches a file in any reply today
 *   (`workspaces/media-references.ts` owns the grammar). They are read out of
 *   the text THIS instance is about to send and never out of anything a peer
 *   sent: a hosted agent's own projected reply, and a local person's message.
 *
 * Nothing here reads what a message SAYS. There is no tool and no new surface.
 *
 * A LINK THAT ONLY WORKS HERE NEVER CROSSES (operator, 2026-09-21). In the
 * CROSSING text every such link is replaced by the file's plain name, and by
 * `<name> (not sent)` when the file could not be offered. They are the sender's
 * own words about its own file, rewritten on the SENDING side before they
 * leave; the local transcript keeps the original text and links. ONE owner,
 * `rewriteA2aWorkspaceLinksForCrossing`, used by both directions.
 *
 * UNDER THE SENDING ACTOR'S OWN AUTHORITY, WITH ITS CHAT'S SESSION KEY. Every
 * file's source reference names the local actor that shared it, and
 * `openA2aTransferSource` asks the access layer again on every open, so a
 * sandboxed agent can only ever offer what its own jail can read. The actor is
 * the chat's agent when that agent runs here; a person's direct chat with an
 * imported agent has no local agent, and the instance's default agent stands in
 * for the person, which is the same choice `transfer-destination.ts` makes for
 * what that chat receives (and its workspace is where the browser uploads a
 * remote chat's attachments).
 *
 * TWO FAILURE RULES, BECAUSE AN ATTACHMENT AND A LINK ARE OWED DIFFERENT THINGS.
 * A person who ATTACHED a file is told when it cannot be offered and the
 * message is not sent: a message that quietly lost its attachment is the
 * success `docs/files.md` forbids. A LINK in somebody's words never stops the
 * words: one that cannot be read is skipped, said as `(not sent)` where it
 * stood and counted in the sending chat's entry, and a reply whose every link
 * was skipped offers nothing and still crosses.
 *
 * ONE SET PER ASSISTANT ROW, keyed by the row's transcript entry id. The same
 * row is read again by a reconnect and by the late-reply pull, and it must
 * offer the SAME set, never a second one. The memory of which row made which
 * set is this process's: after a restart a row streamed again makes a new set
 * (the far end then holds the files twice, in two inbox folders). Bounded, and
 * said here rather than hidden.
 *
 * REUSE. `a2aSafeTransferRelativePaths`, `encodeA2aTransferSourceRef`,
 * `openA2aTransferSource`, `parseWorkspaceMediaReference`, the adapter's
 * `offer` and `unansweredOffers`. New mechanism count: zero.
 */

import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { agentHasLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { loadConfig } from "../../config/config.js";
import type { TransferOffer, TransferRefusalToken } from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { parseWorkspaceMediaReference } from "../../workspaces/media-references.js";
import type { A2aConversationReply } from "../conversation/reply-source.js";
import type { A2aPublicPart } from "../projection/public.js";
import type { A2aContext } from "../store/types.js";
import type { A2aOfferedFiles } from "../transport/reply-stream.js";
import { getA2aInstanceTransfer } from "./instance-transfer-adapter.js";
import { a2aSafeTransferRelativePaths } from "./transfer-relative-paths.js";
import { encodeA2aTransferSourceRef, openA2aTransferSource } from "./transfer-storage.js";

const log = createSubsystemLogger("a2a-files");

/** The most files one set may hold (`instance-transfer/README.md`, "Limits"). Asked here so a reply is cut, not refused. */
export const A2A_CONVERSATION_FILES_MAX = 2_000;

/** How many assistant rows' sets are remembered. Beyond it the oldest is forgotten, with the edge the header states. */
const REMEMBERED_REPLY_ROWS = 512;

/** A media type the component's manifest grammar takes. Anything else is left to its default. */
const MEDIA_TYPE_SHAPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

/** One file somebody here attached or named, as a workspace reference. */
export type A2aConversationFile = {
  /** A workspace id, or the slug a `workspace://` link may carry instead. */
  workspaceId: string;
  /** Workspace-relative. */
  path: string;
  /** The local person's own name for it, when they gave one. */
  fileName?: string;
  mediaType?: string;
  /** An ATTACHMENT: when it cannot be read, nothing is offered at all. A link is merely left out. */
  required?: boolean;
};

export type A2aConversationFilesOffer =
  /** `sent[i]` says whether `files[i]` is in the set. */
  | { ok: true; offer: TransferOffer; sent: boolean[] }
  | { ok: false; reason: TransferRefusalToken | "nothing_readable" };

const fileKey = (file: Pick<A2aConversationFile, "workspaceId" | "path">): string => `${file.workspaceId}\n${file.path}`;

/** The LOCAL actor a chat's files are shared under. See the header. */
export function resolveA2aTransferSendingActor(sessionKey: string): string {
  const chatAgentId = resolveAgentIdFromSessionKey(sessionKey);
  return agentHasLocalResourcePrincipal(chatAgentId) ? chatAgentId : resolveDefaultAgentId(loadConfig());
}

/** Offer one set out of one conversation. See the header for what refuses and what is left out. */
export async function offerA2aConversationFiles(p: {
  contextKey: string;
  sessionKey: string;
  actorAgentId: string;
  files: readonly A2aConversationFile[];
}): Promise<A2aConversationFilesOffer> {
  const adapter = await getA2aInstanceTransfer();
  if (!adapter) {
    return { ok: false, reason: "unavailable" };
  }
  const candidates = p.files.slice(0, A2A_CONVERSATION_FILES_MAX).map((file) => ({
    file,
    sourceRef: encodeA2aTransferSourceRef({
      workspaceId: file.workspaceId,
      path: file.path,
      actorAgentId: p.actorAgentId,
      sessionKey: p.sessionKey,
    }),
  }));
  const sent: boolean[] = p.files.map(() => false);
  const readable: Array<(typeof candidates)[number] & { index: number }> = [];
  for (const [index, candidate] of candidates.entries()) {
    // Asked of the one owner, exactly as the component will ask it, and handed straight back.
    const opened = await openA2aTransferSource(candidate.sourceRef).catch(() => null);
    if (opened && "handle" in opened) {
      await opened.handle.close().catch(() => {});
      readable.push({ ...candidate, index });
    } else if (candidate.file.required) {
      return { ok: false, reason: opened && "reason" in opened ? opened.reason : "unavailable" };
    }
  }
  if (readable.length === 0) {
    return { ok: false, reason: "nothing_readable" };
  }
  const skipped = p.files.length - readable.length;
  const relativePaths = a2aSafeTransferRelativePaths(
    readable.map(({ file }) => ({ path: file.path, ...(file.fileName ? { fileName: file.fileName } : {}) })),
  );
  const made = await adapter.offer({
    contextKey: p.contextKey,
    files: readable.map(({ file, sourceRef }, index) => ({
      sourceRef,
      relativePath: relativePaths[index],
      ...(file.mediaType && file.mediaType.length <= 127 && MEDIA_TYPE_SHAPE.test(file.mediaType)
        ? { mediaType: file.mediaType }
        : {}),
    })),
    names: readable.map(({ file }, index) => file.fileName?.trim() || relativePaths[index]),
    ...(skipped > 0 ? { skipped } : {}),
  });
  if (!made.ok) {
    return made;
  }
  for (const { index } of readable) {
    sent[index] = true;
  }
  return { ok: true, offer: made.offer, sent };
}

/** Every `workspace://` token in a text. What one IS is the parser's to say. */
const WORKSPACE_REFERENCE_TOKEN = /workspace:\/\/[^\s<>()[\]"'`]+/gi;
/** The same token as a markdown link's or image's target, with its label. */
const WORKSPACE_REFERENCE_MARKDOWN = /!?\[([^\]\n]*)\]\(\s*(workspace:\/\/[^\s<>()[\]"'`]+)\s*\)/gi;

function referenceOf(token: string): { file: A2aConversationFile; name: string; token: string } | null {
  // Trailing punctuation belongs to the sentence, never to a path.
  const trimmed = token.replace(/[.,;:!?]+$/, "");
  try {
    const parsed = parseWorkspaceMediaReference(trimmed);
    return {
      file: { workspaceId: parsed.workspaceIdOrSlug, path: parsed.relativePath },
      name: parsed.fileName,
      token: trimmed,
    };
  } catch {
    // Not a reference the owner reads. It stays text and nothing else.
    return null;
  }
}

/** The files a text names as `workspace://` links, once each, in order, cut at the most a set may hold. */
export function a2aFilesNamedInText(text: string): A2aConversationFile[] {
  const files = new Map<string, A2aConversationFile>();
  for (const token of text.match(WORKSPACE_REFERENCE_TOKEN) ?? []) {
    const reference = referenceOf(token);
    if (reference && !files.has(fileKey(reference.file)) && files.size < A2A_CONVERSATION_FILES_MAX) {
      files.set(fileKey(reference.file), reference.file);
    }
  }
  return [...files.values()];
}

/**
 * A text as it may CROSS: every `workspace://` link replaced by the file's plain name.
 *
 * THE ONE OWNER of the rewrite, for both directions. `wasSent` answers for the
 * file a link names; a link whose file is not in the set reads `<name> (not
 * sent)`. A markdown link or image keeps its label and loses its target, so the
 * far side never renders a dead link or a broken picture. A token the grammar's
 * owner does not read is left exactly as it was.
 */
export function rewriteA2aWorkspaceLinksForCrossing(
  text: string,
  wasSent: (file: Pick<A2aConversationFile, "workspaceId" | "path">) => boolean,
): string {
  const shown = (reference: NonNullable<ReturnType<typeof referenceOf>>): string =>
    wasSent(reference.file) ? reference.name : `${reference.name} (not sent)`;
  return text
    .replace(WORKSPACE_REFERENCE_MARKDOWN, (whole: string, label: string, token: string) => {
      const reference = referenceOf(token);
      if (!reference || reference.token !== token) {
        return whole;
      }
      const said = label.trim();
      return said && said !== reference.name ? `${said} (${shown(reference)})` : shown(reference);
    })
    .replace(WORKSPACE_REFERENCE_TOKEN, (token: string) => {
      const reference = referenceOf(token);
      return reference ? `${shown(reference)}${token.slice(reference.token.length)}` : token;
    });
}

/** What became of the files one text named: the set, and the text as it may cross. */
async function offerAndRewrite(p: {
  contextKey: string;
  sessionKey: string;
  actorAgentId: string;
  text: string;
  attachments?: readonly A2aConversationFile[];
}): Promise<{ ok: true; text: string; offer?: TransferOffer } | { ok: false; reason: string }> {
  const attachments = (p.attachments ?? []).map((file) => ({ ...file, required: true }));
  const attached = new Set(attachments.map(fileKey));
  const files = [...attachments, ...a2aFilesNamedInText(p.text).filter((file) => !attached.has(fileKey(file)))];
  if (files.length === 0) {
    return { ok: true, text: p.text };
  }
  let offered: A2aConversationFilesOffer;
  try {
    offered = await offerA2aConversationFiles({ ...p, files });
  } catch (error) {
    log.warn(
      `evt=a2a_conversation_files_offer_failed context=${p.contextKey}` +
        ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    offered = { ok: false, reason: "unavailable" };
  }
  if (!offered.ok && attachments.length > 0) {
    // An ATTACHMENT that cannot be offered stops the message. See the header.
    return { ok: false, reason: offered.reason };
  }
  if (!offered.ok) {
    log.info(`evt=a2a_named_files_not_offered context=${p.contextKey} named=${files.length} reason=${offered.reason}`);
  }
  const sent = new Set(offered.ok ? files.filter((_, index) => offered.sent[index]).map(fileKey) : []);
  return {
    ok: true,
    text: rewriteA2aWorkspaceLinksForCrossing(p.text, (file) => sent.has(fileKey(file))),
    ...(offered.ok ? { offer: offered.offer } : {}),
  };
}

/**
 * A local person's message, on its way out of `chat.send`'s remote branch.
 *
 * `text` is what they typed with the `<chat-attachments>` manifest ALREADY
 * lifted out by its codec, and `attachments` is what the manifest held.
 */
export async function prepareA2aOutgoingFiles(p: {
  contextKey: string;
  sessionKey: string;
  text: string;
  attachments: ReadonlyArray<{ workspaceId: string; path: string; fileName: string; mimeType: string }>;
}): Promise<{ ok: true; text: string; offer?: TransferOffer } | { ok: false; reason: string }> {
  return await offerAndRewrite({
    contextKey: p.contextKey,
    sessionKey: p.sessionKey,
    actorAgentId: resolveA2aTransferSendingActor(p.sessionKey),
    text: p.text,
    attachments: p.attachments.map((ref) => ({
      workspaceId: ref.workspaceId,
      path: ref.path,
      fileName: ref.fileName,
      mediaType: ref.mimeType,
    })),
  });
}

// What became of each assistant row's files, or is becoming of them now. See "ONE SET PER ASSISTANT ROW".
const crossingForRow = new Map<string, Promise<A2aPublicPart[]>>();

/** For a test. */
export function resetA2aConversationFileOffersForTests(): void {
  crossingForRow.clear();
}

async function offerWhatTheReplyNames(conversation: A2aContext, reply: A2aConversationReply): Promise<A2aPublicPart[]> {
  const parts: A2aPublicPart[] = [];
  for (const part of reply.parts) {
    if (part.kind !== "text") {
      parts.push(part);
      continue;
    }
    const prepared = await offerAndRewrite({
      contextKey: conversation.contextKey,
      sessionKey: conversation.localSessionKey,
      // THE HOSTED AGENT'S OWN, never the default agent's: its jail is the bound on what it can share.
      actorAgentId: conversation.localAgentId,
      text: part.text,
    });
    // No attachment is ever required of a reply, so this cannot refuse; the belt keeps the words.
    parts.push({ kind: "text", text: prepared.ok ? prepared.text : part.text });
  }
  return parts;
}

/**
 * `reply-stream.ts`'s `offeredFiles`, for the PAIRED route only.
 *
 * Given the reply the next frame will carry, the files it names are offered
 * first, once per row for the life of this process, and the reply is handed
 * back as it may cross. Then everything this conversation has on offer and
 * unanswered is handed over, which is what makes a reconnect and the late pull
 * carry the same set again.
 */
export async function a2aOfferedFilesFor(conversation: A2aContext, reply?: A2aConversationReply): Promise<A2aOfferedFiles> {
  let crossing: A2aPublicPart[] | undefined;
  if (reply && conversation.role === "server") {
    const row = `${conversation.contextKey}\n${reply.entryId}`;
    let making = crossingForRow.get(row);
    if (!making) {
      making = offerWhatTheReplyNames(conversation, reply);
      crossingForRow.set(row, making);
      if (crossingForRow.size > REMEMBERED_REPLY_ROWS) {
        const oldest = crossingForRow.keys().next().value;
        if (oldest !== undefined) {
          crossingForRow.delete(oldest);
        }
      }
    }
    crossing = await making;
  }
  const sets = (await getA2aInstanceTransfer())?.unansweredOffers(conversation.contextKey) ?? [];
  return { sets, ...(crossing ? { crossing } : {}) };
}
