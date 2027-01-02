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
 * `rewriteA2aWorkspaceLinksForCrossing` (`workspace-links-crossing.ts`, a leaf,
 * so a public link's door uses the same one), used by both directions.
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
 * offer the SAME set, never a second one. Within a process the memory below
 * answers at once; across a restart the component does, because each text part
 * of a row is offered under its own reference (`<entry id>#<part>`, the
 * component's `ref`, follow-up 13), and the same reference while the set is
 * open is the same set.
 *
 * REUSE. `a2aSafeTransferRelativePaths`, `encodeA2aTransferSourceRef`,
 * `openA2aTransferSource`, `parseWorkspaceMediaReference`, the adapter's
 * `offer` and `unansweredOffers`. New mechanism count: zero.
 */

import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { agentHasLocalResourcePrincipal, readAgentJailStatus } from "../../agents/policy/local-resource-principal.js";
import { loadConfig } from "../../config/config.js";
import type { TransferOffer, TransferRefusalToken } from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { A2aConversationReply } from "../conversation/reply-source.js";
import type { A2aPublicPart } from "../projection/public.js";
import type { A2aContext } from "../store/types.js";
import type { A2aOfferedFiles } from "../transport/reply-stream.js";
import { getA2aInstanceTransfer } from "./instance-transfer-adapter.js";
import { a2aTransferTag } from "./transfer-contract.js";
import { a2aSafeTransferRelativePaths } from "./transfer-relative-paths.js";
import { encodeA2aTransferSourceRef, openA2aTransferSource } from "./transfer-storage.js";
import { a2aWorkspaceLinkedFiles, rewriteA2aWorkspaceLinksForCrossing } from "./workspace-links-crossing.js";

// The rewrite's one owner is a leaf of its own, so the public route can use it; callers here still see it.
export { rewriteA2aWorkspaceLinksForCrossing } from "./workspace-links-crossing.js";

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

/** Why one file is not in a set: the access layer's word, or `over_limit` past the most a set may hold. */
export type A2aConversationFileLeftOut = TransferRefusalToken | "over_limit";

export type A2aConversationFilesOffer =
  /** `sent[i]` says whether `files[i]` is in the set, and `leftOut[i]` why not when it is not. */
  | { ok: true; offer: TransferOffer; sent: boolean[]; leftOut: Array<A2aConversationFileLeftOut | undefined> }
  | {
      ok: false;
      reason: TransferRefusalToken | "nothing_readable";
      /** For `nothing_readable`: why each file could not be read. */
      leftOut?: Array<A2aConversationFileLeftOut | undefined>;
    };

const fileKey = (file: Pick<A2aConversationFile, "workspaceId" | "path">): string =>
  `${file.workspaceId}\n${file.path}`;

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
  /** What is being sent, in this instance's own words: the same ref while its set is open is the same set. */
  ref?: string;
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
  const leftOut: Array<A2aConversationFileLeftOut | undefined> = p.files.map((_, index) =>
    index < candidates.length ? undefined : "over_limit",
  );
  const readable: Array<(typeof candidates)[number] & { index: number }> = [];
  for (const [index, candidate] of candidates.entries()) {
    // Asked of the one owner, exactly as the component will ask it, and handed straight back.
    const opened = await openA2aTransferSource(candidate.sourceRef).catch(() => null);
    if (opened && "handle" in opened) {
      await opened.handle.close().catch(() => {});
      readable.push({ ...candidate, index });
      continue;
    }
    const reason = opened && "reason" in opened ? opened.reason : "unavailable";
    if (candidate.file.required) {
      return { ok: false, reason };
    }
    leftOut[index] = reason;
  }
  if (readable.length === 0) {
    return { ok: false, reason: "nothing_readable", leftOut };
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
    ...(p.ref !== undefined ? { ref: p.ref } : {}),
  });
  if (!made.ok) {
    return made;
  }
  for (const { index } of readable) {
    sent[index] = true;
  }
  return { ok: true, offer: made.offer, sent, leftOut };
}

/** The files a text names as `workspace://` links, once each, in order, cut at the most a set may hold. */
export function a2aFilesNamedInText(text: string): A2aConversationFile[] {
  return a2aWorkspaceLinkedFiles(text, A2A_CONVERSATION_FILES_MAX);
}

/**
 * ONE JOURNAL LINE PER FILE a message attached or named, on the sending side:
 * `offered` in which set, or `not_sent` and why. Keyed by the context key and
 * the set's tag (the digest the component logs), and by the file's place in the
 * message, never by its path or name. What became of the set afterwards is the
 * adapter's line (`evt=a2a_transfer_settled`).
 */
function logWhatBecameOfEachFile(
  contextKey: string,
  files: readonly A2aConversationFile[],
  offered: A2aConversationFilesOffer,
): void {
  const set = offered.ok ? a2aTransferTag(offered.offer.setId) : "none";
  for (const [index, file] of files.entries()) {
    const why = offered.ok ? offered.leftOut[index] : (offered.leftOut?.[index] ?? offered.reason);
    const said =
      `evt=a2a_conversation_file context=${contextKey} set=${set} file=${index + 1}/${files.length}` +
      ` as=${file.required ? "attachment" : "link"}`;
    if (offered.ok && offered.sent[index]) {
      log.info(`${said} outcome=offered`);
    } else {
      log.warn(`${said} outcome=not_sent reason=${why ?? "unavailable"}`);
    }
  }
}

/** What became of the files one text named: the set, and the text as it may cross. */
async function offerAndRewrite(p: {
  contextKey: string;
  sessionKey: string;
  actorAgentId: string;
  text: string;
  attachments?: readonly A2aConversationFile[];
  ref?: string;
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
  logWhatBecameOfEachFile(p.contextKey, files, offered);
  if (!offered.ok && attachments.length > 0) {
    // An ATTACHMENT that cannot be offered stops the message. See the header.
    return { ok: false, reason: offered.reason };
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

/** Whether a hosted reply written under this turn may offer its `workspace://` files. */
export function a2aHostedReplyMayOfferFiles(
  conversation: Pick<A2aContext, "localAgentId" | "localSessionKey">,
  turn: { turnOrigin?: MessageOrigin; scheduledJobs?: readonly string[] },
): boolean {
  return (
    (turn.turnOrigin === "operator" && !turn.scheduledJobs?.length) ||
    readAgentJailStatus(conversation.localAgentId, { sessionKey: conversation.localSessionKey }) === "jailed"
  );
}

async function offerWhatTheReplyNames(conversation: A2aContext, reply: A2aConversationReply): Promise<A2aPublicPart[]> {
  // Files named in a hosted reply follow the turn that wrote it.
  const mayOffer = a2aHostedReplyMayOfferFiles(conversation, reply);
  const parts: A2aPublicPart[] = [];
  for (const [index, part] of reply.parts.entries()) {
    if (part.kind !== "text") {
      parts.push(part);
      continue;
    }
    if (!mayOffer) {
      parts.push({ kind: "text", text: rewriteA2aWorkspaceLinksForCrossing(part.text, () => false) });
      continue;
    }
    const prepared = await offerAndRewrite({
      contextKey: conversation.contextKey,
      sessionKey: conversation.localSessionKey,
      // THE HOSTED AGENT'S OWN, never the default agent's: its jail is the bound on what it can share.
      actorAgentId: conversation.localAgentId,
      text: part.text,
      // The row and the part: the same text streamed again, after a restart too, is the same set.
      ref: `${reply.entryId}#${index}`,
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
export async function a2aOfferedFilesFor(
  conversation: A2aContext,
  reply?: A2aConversationReply,
): Promise<A2aOfferedFiles> {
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
