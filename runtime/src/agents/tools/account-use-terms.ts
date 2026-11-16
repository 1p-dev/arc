/**
 * The terms an account's use_for card shows (the `providers` tool), beside what the last step of adding an account
 * shows: a typical cost for each kind, from the catalogue's price for the provider's model of that kind; what the
 * account receives for the kinds; and the provider's own pages on its terms and its use of data, from the catalogue's
 * links. Nothing here is a claim of ours about the provider: a kind the catalogue has no price for has no cost line,
 * and a provider whose file has no terms page gets "check its terms" on the card, never a guess.
 */

import type { RoutingKind } from "../../canon/routing-kinds.js";
import { kindOfPurpose, type KindPurpose } from "../../catalog/catalogue-format.js";
import {
  curatedDefaultFor,
  curatedImageModelIdsForProvider,
  curatedJudgementModelIdsForProvider,
  curatedKindModel,
  curatedProviderPageLinks,
  curatedRowsForProvider,
} from "../../catalog/curated-models.js";
import { chatPriceText, kindPriceText } from "./models-kinds.js";

/** What Player One sends the account for each kind: the part of the operator's data that leaves for the provider. */
export const KIND_SENDS: Readonly<Record<RoutingKind, string>> = {
  chat: "your messages and the chat so far",
  judgement: "the text being judged and the questions asked about it",
  "web-search": "your search queries",
  "image-generation": "the description of each image to make",
  "image-description": "the images to describe",
  "video-description": "the videos to describe",
  "pdf-reading": "the PDFs to read",
  transcription: "the recordings to transcribe",
  "spoken-replies": "the text to speak",
  "live-voice": "the audio of each call",
  // A call's lists are the account's Live calls use (canon `accountUseOf`): the same audio.
  "call-listening": "the audio of each call",
  realtime: "the audio of each call",
  embedding: "the text of the files indexed for memory search",
};

function listWords(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** The provider's model of a chat-row kind (a chat, decision or image row), when the catalogue names one. */
function chatRowFor(
  provider: string,
  kind: RoutingKind,
): { name: string; cost?: { input: number; output: number } } | undefined {
  const rows = curatedRowsForProvider(provider);
  const id =
    kind === "judgement"
      ? curatedJudgementModelIdsForProvider(provider)[0]
      : kind === "image-generation"
        ? curatedImageModelIdsForProvider(provider)[0]
        : kind === "image-description" || kind === "video-description" || kind === "web-search"
          ? curatedDefaultFor(provider, kind)
          : kind === "chat" || kind === "pdf-reading"
            ? rows.find((row) => row.recommended)?.id
            : undefined;
  const row = id ? rows.find((candidate) => candidate.id === id) : undefined;
  return row ? { name: row.name ?? row.id, cost: row.cost } : undefined;
}

/** The purpose a kind's own catalogue block answers to, for the kinds kept outside the chat rows. */
const KIND_BLOCK_PURPOSE: Partial<Record<RoutingKind, KindPurpose>> = {
  transcription: "transcription",
  "spoken-replies": "speech",
  "live-voice": "realtime-voice",
  embedding: "embedding",
  "web-search": "search",
};

/** One line of what a kind typically costs on the provider, as the catalogue publishes it, or undefined. */
export function typicalCostLine(provider: string, kind: RoutingKind): string | undefined {
  const purpose = KIND_BLOCK_PURPOSE[kind];
  const modelKind = purpose ? kindOfPurpose(purpose) : undefined;
  if (purpose && modelKind) {
    const id = curatedDefaultFor(provider, purpose);
    const row = id ? curatedKindModel(modelKind, provider, id) : undefined;
    const price = kindPriceText(row?.price);
    if (row && price) {
      return `${row.name ?? row.id}: ${price}`;
    }
  }
  const chat = chatRowFor(provider, kind);
  const price = chatPriceText(chat?.cost);
  return chat && price && price !== "no per-token price" ? `${chat.name}: ${price}` : undefined;
}

export type AccountUseTerms = {
  costs: string[];
  sends: string;
  terms?: string;
  dataUse?: string;
};

/** The terms the card shows for an account of `provider` switched on for `kinds`. */
export function accountUseTerms(provider: string, kinds: readonly RoutingKind[]): AccountUseTerms {
  const links = curatedProviderPageLinks(provider);
  const costs = [...new Set(kinds.flatMap((kind) => typicalCostLine(provider, kind) ?? []))];
  return {
    costs,
    sends: `It receives ${listWords(kinds.map((kind) => KIND_SENDS[kind]))}.`,
    ...(links?.terms ? { terms: links.terms } : {}),
    ...(links?.dataUse ? { dataUse: links.dataUse } : {}),
  };
}
