import type { ShareRequestView } from "./share-types";
import { asRow, readFinite, readId, readString, readStringOrNull } from "./wire-read";

/** What a join request card draws, from a `share-request` entry or a request view. */
export type ShareRequestCardData = {
  /** Empty when the entry carried none: the card then offers no buttons. */
  requestId: string;
  shareName: string;
  displayName: string;
  installation: string;
  agentName: string;
  host: string;
  keyFingerprint: string;
  claimedSender: string | null;
  state: "pending" | "approved" | "refused" | "expired";
  expiresAt: number | null;
};

const EVENT_STATES: Readonly<Record<string, ShareRequestCardData["state"]>> = {
  requested: "pending",
  approved: "approved",
  refused: "refused",
  expired: "expired",
};

/** Core's `ShareRequestEntryData` (types.ts), read once; null when it is not a share request at all. */
export function readShareRequestCard(data: Record<string, unknown> | undefined): ShareRequestCardData | null {
  if (!data || data.source !== "share-request") return null;
  const asker = asRow(data.asker) ?? {};
  return {
    // Only a string id ever travels, and only as RPC data.
    requestId: readId(data.requestId) ?? "",
    shareName: readString(data.shareName),
    displayName: readString(asker.displayName),
    installation: readString(asker.installation),
    agentName: readString(asker.agentName),
    host: readString(asker.host),
    keyFingerprint: readString(asker.keyFingerprint),
    claimedSender: readStringOrNull(asker.claimedSender),
    // An unknown event offers no buttons.
    state: typeof data.event === "string" && Object.hasOwn(EVENT_STATES, data.event) ? EVENT_STATES[data.event] : "expired",
    expiresAt: readFinite(data.expiresAt),
  };
}

export function requestCardFromView(request: ShareRequestView): ShareRequestCardData {
  return {
    requestId: request.requestId,
    shareName: request.shareName,
    displayName: request.displayName,
    installation: request.installation,
    agentName: request.agentName,
    host: request.host,
    keyFingerprint: request.keyFingerprint,
    claimedSender: request.claimedSender,
    state: request.state,
    expiresAt: request.expiresAt,
  };
}
