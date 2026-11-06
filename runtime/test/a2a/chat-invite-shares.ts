/**
 * A chat invite as the e2e journeys drive it: a share of kind `chat`
 * (private-repo/1p/plans/shared-documents/ D13, D29; lanes/fold.md F3), made, read and ended
 * through `shares.*`, and joined with `shares.join`, each on a person's own
 * connection, because making and joining one are a person's acts or an
 * approved card's (security review finding 6).
 */

import { A2A_TWO_INSTANCE_TEST_ENV } from "../../src/a2a/two-instance-test-mode.js";
import { personRpc } from "./person-client.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

/**
 * The joiner's environment. Both instances are on `http://127.0.0.1:<port>`,
 * and core's link reader takes an `http:` link only in the two-instance test
 * mode (finding 22), which needs this variable beside the harness provider.
 * Its value is the reply watch deadline, the file journeys' two minutes.
 */
export const CHAT_JOINER_TEST_MODE_ENV = { [A2A_TWO_INSTANCE_TEST_ENV]: String(120_000) };

type ShareAnswer = {
  ok?: boolean;
  code?: string;
  message?: string;
  link?: string;
  share?: { shareId?: string; chat?: { uses?: number } };
  shares?: Array<{ shareId?: string; chat?: { uses?: number; state?: string } }>;
  kind?: string;
  sessionKey?: string;
  importedAgentId?: string;
};

export type ChatInvite = { shareId: string; link: string };
export type ChatJoin = { sessionKey: string; importedAgentId: string };

function refused(what: string, answer: ShareAnswer): Error {
  return new Error(`${what} was refused: ${answer.code ?? "no code"} ${answer.message ?? ""}`.trim());
}

/** Invite another installation into a hosted chat; the link comes back to the person. */
export async function makeChatInvite(
  instance: PlayerOneInstance,
  params: { sessionKey: string; expiresInDays?: number; maxUses?: number },
): Promise<ChatInvite> {
  const made = await personRpc<ShareAnswer>(instance, "shares.create", { kind: "chat", ...params });
  if (made.ok !== true || !made.link || !made.share?.shareId) {
    throw refused("making the chat invite", made);
  }
  return { shareId: made.share.shareId, link: made.link };
}

/** How many joins an invite has admitted, from its row in `shares.list`. */
export async function chatInviteUses(instance: PlayerOneInstance, shareId: string): Promise<number | undefined> {
  const listed = await personRpc<ShareAnswer>(instance, "shares.list", {});
  return listed.shares?.find((share) => share.shareId === shareId)?.chat?.uses;
}

/** Withdraw an invite: its link answers `join_revoked` from now on. */
export async function endChatInvite(instance: PlayerOneInstance, shareId: string): Promise<void> {
  const ended = await personRpc<ShareAnswer>(instance, "shares.end", { shareId });
  if (ended.ok !== true) {
    throw refused("ending the chat invite", ended);
  }
}

/** Join from a chat invite's link: the joined chat, or the refusal's code. */
export async function joinChatLink(
  instance: PlayerOneInstance,
  link: string,
): Promise<({ ok: true } & ChatJoin) | { ok: false; code: string }> {
  const answer = await personRpc<ShareAnswer>(instance, "shares.join", { link });
  if (answer.ok === true && answer.kind === "chat" && answer.sessionKey && answer.importedAgentId) {
    return { ok: true, sessionKey: answer.sessionKey, importedAgentId: answer.importedAgentId };
  }
  return { ok: false, code: answer.code ?? "no code" };
}

/** Join, or throw with the refusal's code. */
export async function joinChat(instance: PlayerOneInstance, link: string): Promise<ChatJoin> {
  const joined = await joinChatLink(instance, link);
  if (!joined.ok) {
    throw new Error(`joining the chat was refused: ${joined.code}`);
  }
  return { sessionKey: joined.sessionKey, importedAgentId: joined.importedAgentId };
}
