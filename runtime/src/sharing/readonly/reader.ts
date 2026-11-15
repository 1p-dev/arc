/**
 * What a person's own page asks of a read-only copy beyond making it: the
 * chat's files the dialog offers to include, and, for a copy open only to
 * people signed in to this instance, the one-time way in (`signin.ts`).
 */

import { externalSenderLabel } from "../../sessions/chat-row-speaker.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { shareLinkDigest } from "../link.js";
import {
  agentWorkspaceOf,
  agentWrittenPicks,
  attachmentPicks,
  panelFilePicks,
  readonlyFileCandidates,
  type ReadonlyFileCandidate,
} from "./files.js";
import { mintReadonlySigninCode } from "./signin.js";
import { findReadonlyCopyByDigest } from "./store.js";
import { readChatMessages } from "./take.js";
import { READONLY_ROUTE_PREFIX } from "./types.js";

/**
 * The chat's files a copy may offer: its file tabs (marked as in the preview
 * panel, the default), the operator's attachments (never in a chat on a
 * channel, whose rows are an outside sender's) and the files its agent wrote.
 */
export async function listReadonlyFileCandidates(
  sessionKey: string,
  now: number = Date.now(),
): Promise<ReadonlyFileCandidate[]> {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  const messages = (await readChatMessages(sessionKey).catch(() => null)) ?? [];
  const workspace = agentId ? await agentWorkspaceOf(agentId) : null;
  return readonlyFileCandidates({
    panel: panelFilePicks(sessionKey, now),
    attachments: externalSenderLabel(sessionKey) === undefined ? attachmentPicks(messages) : [],
    written: agentWrittenPicks(messages, workspace),
  });
}

/**
 * The path a signed-in person's browser goes to for a copy open only to people
 * signed in to this instance, with a one-time code; null for any other token
 * (unknown, rotated, ended, expired, or a copy open to anyone).
 */
export function readonlySigninPath(token: string, now: number): string | null {
  const digest = shareLinkDigest(token);
  const copy = digest ? findReadonlyCopyByDigest(digest) : null;
  if (!copy || copy.state !== "active" || copy.access !== "signed_in") {
    return null;
  }
  if (copy.expiresAt !== null && copy.expiresAt <= now) {
    return null;
  }
  const code = mintReadonlySigninCode(copy, now);
  return `${READONLY_ROUTE_PREFIX}/${token}/signin?code=${code}`;
}
