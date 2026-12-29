import { activeBillingMeaningIndexRow } from "@/components/routing-list/copy";
import type { ModelPurpose, ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { ROUTING_KINDS, type RoutingKind } from "@/lib/provider-kinds";

/**
 * The kinds nothing is used for automatically, for the Accounts page's top
 * line (routing experience, section 05, "With nothing set"). Each answer is the
 * runtime's: a kind's own list as `models.purposes` sends it, used
 * automatically when its upper list has a row, and chat's from the accounts'
 * own answer for chat. Only kinds a connected account serves are named, so the
 * line speaks of what the operator switched off, not of every kind no provider
 * here offers. A kind whose list the runtime does not send
 * is never named: no answer is not "nothing".
 */

/** Where each kind's list is in the `models.purposes` answer. */
const LIST_OF_KIND: Partial<Record<RoutingKind, ModelPurpose | "liveVoice" | "pdfReading">> = {
  judgement: "judgement",
  "web-search": "web-search",
  "image-generation": "image-generation",
  "image-description": "image-description",
  "video-description": "video-description",
  transcription: "transcription",
  "spoken-replies": "speech",
  "live-voice": "liveVoice",
  "pdf-reading": "pdfReading",
  embedding: "embedding",
};

function listOf(purposes: ModelPurposes, kind: RoutingKind): PurposeLists | undefined {
  const where = LIST_OF_KIND[kind];
  if (!where) return undefined;
  if (where === "liveVoice") return purposes.liveVoice?.lists;
  if (where === "pdfReading") return purposes.pdfReading?.lists;
  return purposes.purposes?.[where]?.lists;
}

export function kindsWithNothingAutomatic(params: {
  purposes: ModelPurposes | null;
  /** The kinds the connected accounts serve, from their Used for answers. */
  served: readonly RoutingKind[];
  /** Some account is used automatically for chat (the runtime's answer on each account). */
  chatHasAutomaticAccount: boolean;
}): RoutingKind[] {
  const served = new Set(params.served);
  return ROUTING_KINDS.filter((kind) => {
    if (!served.has(kind)) return false;
    if (kind === "chat") return !params.chatHasAutomaticAccount;
    const lists = params.purposes ? listOf(params.purposes, kind) : undefined;
    if (kind === "embedding" && activeBillingMeaningIndexRow(lists) !== undefined) return false;
    return lists !== undefined && Array.isArray(lists.routable) && lists.routable.length === 0;
  });
}
