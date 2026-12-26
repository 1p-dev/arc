/**
 * Whether a message in the model's copy still waits for its sender's label. The label comes from what the runtime
 * recorded about the sender (`pi-embedded-runner/team-chat-model-context.ts`), never from the text, and it is written
 * per message, so a message that waits for one is not merged with its neighbors (`pi-embedded-helpers/turns.ts`): a
 * merge keeps the later message's record alone.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isHostedOwnerInputProvenance, localSourceModelMarker } from "../sessions/input-provenance.js";
import { FLOW_SOURCE_CHANNEL, isHttpApiSourceChannel, isLocalAppSourceChannel } from "../sessions/remote-author.js";
import { normalizeTeamChatRecord } from "../sessions/team-chat.js";

/**
 * On a copy the runtime has labeled. A symbol, so nothing read from a transcript or a wire can carry it; it is kept by
 * the shallow copies a request's messages go through and left out when the request is written.
 */
const SENDER_LABELED = Symbol("player-one.senderLabeled");

/**
 * Whether a message records a sender the model's copy names: a teammate, a peer, an app, a flow, or the owner writing
 * privately in a chat another instance opened. Field reads first: this runs on every message of every request.
 */
export function carriesSenderRecord(message: unknown): boolean {
  const row = message as { role?: unknown; teamChat?: unknown; provenance?: unknown } | null | undefined;
  if (row?.role !== "user") {
    return false;
  }
  const provenance = row.provenance as { kind?: unknown; localAuthor?: unknown; sourceChannel?: unknown } | undefined;
  const channel = provenance?.sourceChannel;
  if (channel === FLOW_SOURCE_CHANNEL || isHttpApiSourceChannel(channel) || isLocalAppSourceChannel(channel)) {
    if (localSourceModelMarker(provenance)) {
      return true;
    }
  }
  if (provenance?.kind === "internal_system") {
    return false;
  }
  return (
    provenance?.kind === "remote_peer" ||
    (Boolean(row.teamChat) && normalizeTeamChatRecord(row.teamChat) !== undefined) ||
    (provenance?.localAuthor !== undefined && isHostedOwnerInputProvenance(provenance))
  );
}

export function markSenderLabeled<T extends AgentMessage>(copy: T): T {
  return { ...copy, [SENDER_LABELED]: true };
}

export function awaitsSenderLabel(message: unknown): boolean {
  return carriesSenderRecord(message) && (message as Record<symbol, unknown>)[SENDER_LABELED] !== true;
}
