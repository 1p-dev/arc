import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  fetchPurposes,
  getPurposesSnapshot,
  retainPurposesReader,
  subscribePurposes,
} from "@/gateway/modelPurposesShared";
import type { ModelSwitch } from "@/gateway/kindLists";
import type { AccountKind } from "@/lib/accountKind";
import type { BillingPhrase } from "@/lib/billingPhrase";
import type { CoveredAccount } from "@/lib/coveredAccounts";
import type { ModelAvailabilityVerdict } from "@/lib/modelAvailability";

/**
 * `models.purposes`, the admin model pages' one read. For each job a model
 * does besides chatting (a purpose, named as the runtime's model catalogue
 * names it), the providers the runtime can do it with, their rows, the
 * catalogue's default, whether each is usable here and why not, and the saved
 * choice as the runtime reads it. The pages name no model of their own and
 * re-implement no rule: they draw this answer and write the setting a pick
 * belongs to. Mirrors runtime/src/gateway/server-methods/model-purposes.ts.
 */

export type ModelPurpose =
  | "image-generation"
  | "image-description"
  | "video-description"
  | "web-search"
  | "audio-description"
  | "transcription"
  | "realtime-transcription"
  | "speech"
  | "narration"
  | "realtime-voice"
  | "embedding"
  | "judgement";

export type PurposeRow = {
  id: string;
  name: string;
  tagline?: string;
  description?: string;
  releasedAt?: string;
  /** Transcription: true when it streams, so a live call can use it. */
  realtime?: boolean;
  /** Speech and realtime: the fixed voices it takes. */
  voices?: string[];
  /**
   * Speech and realtime: what the provider states about some of those voices
   * (gender, accent, a description, use cases), by voice id. A voice with no
   * entry has none stated. Mirrors the catalogue's `VoiceDetail`.
   */
  voiceDetails?: Record<string, PurposeVoiceDetail>;
  /** Speech: it takes speaking instructions. */
  instructions?: true;
  /**
   * Spoken replies: false when a live call cannot speak with it (no socket the
   * connected voice-bot speaks for its provider serves it), so calls speak with
   * the provider's default instead.
   */
  liveCalls?: false;
  /** Embedding: what it embeds. */
  input?: string[];
  /** Embedding: the vector length it returns by default. */
  dimensions?: number;
  /** Embedding: the lengths it can be asked for. */
  dimensionOptions?: number[];
};

export type PurposeVoiceDetail = {
  gender?: "female" | "male" | "neutral";
  accent?: string;
  description?: string;
  useCases?: string[];
};

export type PurposeUnusableReason =
  | "not-connected"
  | "not-used-in-arc"
  | "not_used_in_arc"
  | "switched-off"
  | "unavailable"
  | "needs-api-key"
  | "not-for-others"
  | "not-for-unattended"
  | "only-when-picked"
  | "not-in-pool";

export type PurposeCurrent = {
  saved: string;
  /** The row the runtime uses for the saved choice, when it is one of the rows. */
  row?: string;
  status: "current" | "replaced" | "not-offered";
};

export type PurposeProvider = {
  /** The catalogue provider id (for a web-search provider that runs no model, its own id). */
  provider: string;
  /** The id the setting uses for this provider, when it differs from `provider`. */
  settingId?: string;
  /** A display name, for a provider the catalogue has no file for, or Player One Voice's. */
  label?: string;
  rows: PurposeRow[];
  /** The catalogue's default row for this purpose on this provider. */
  default?: string;
  usable: boolean;
  reason?: PurposeUnusableReason;
  /** Canonical availability verdict from the runtime when present. */
  verdict?: ModelAvailabilityVerdict;
  current?: PurposeCurrent;
  /** The kind of account this use runs on here ("api", "subscription" or "included"): a key of the use's own for voice and web search, the provider's accounts otherwise. Absent when the catalogue has no file for the provider. */
  accountKind?: AccountKind;
};

/**
 * One row of a kind's list (decision models, web search, image generation and description, video description, transcription): a model on a
 * provider, or a search provider. Mirrors the runtime's PurposeListRow
 * (gateway/server-methods/model-purpose-lists.ts).
 */
export type PurposeListRow = {
  /** The row's key in the lists: `provider/model`, or a search provider's id. */
  key: string;
  /** The catalogue provider the row runs on. */
  provider: string;
  /** The model id, for a model kind. */
  id?: string;
  settingId?: string;
  /** The model's name, or the search provider's. */
  name: string;
  /** A display name for a provider the catalogue has no file for. */
  label?: string;
  accountKind?: AccountKind;
  /** The provider can serve it now, and its model is neither ignored nor turned off for the kind. A row that cannot is still in its list, marked. */
  usable: boolean;
  reason?: PurposeUnusableReason;
  /** Canonical availability verdict from the runtime when present. */
  verdict?: ModelAvailabilityVerdict;
  /** The operator ignored the model: off, whichever list it is in. */
  ignored?: true;
  /** The operator placed this row, rather than the catalogue's order leaving it there. */
  placed: boolean;
  /** How the row bills, in one of the five phrases (the canon's ids, `billing-phrase.ts`): read through `billingPhraseFromWire`, which drops one this build does not know. */
  billing?: BillingPhrase;
  /** The level that decided which list the row is in: off, allowed, the account, blocked, or nothing above. */
  decidedBy?: DecidingLevel;
  /**
   * The row's own switch for the kind, absent when it has none and follows its account. Not `decidedBy`, which names
   * the level that won (an allowed row whose provider cannot serve is decided "off"): Undo puts this back.
   */
  switch?: Exclude<ModelSwitch, null>;
  /** A row turned off: the switch it had before, which Turn back on puts back. Absent: none, it follows its account again. */
  offFrom?: Exclude<ModelSwitch, null | "off">;
  /**
   * A voice list's row (Speech, Transcription, Live calls): what it can be used for, the runtime's ids
   * (`voice/voice-list-uses.ts`).
   */
  uses?: string[];
  /**
   * The operator allowed the row, but its account bills and was never allowed for the kind, so nothing uses it by
   * itself: drawn as "Needs your OK", with Allow for `needsOkAccount` (the runtime's canon `needsOk`).
   */
  needsOk?: true;
  /** The account (an account id) the row's Allow asks to use for the kind. */
  needsOkAccount?: string;
  /** A model that bills and waits for its own yes: the accounts allowing it covers. */
  allowAccounts?: CoveredAccount[];
  /** Search chats by meaning is on and built on this model: turning the row off for Memory search pauses it. */
  meaningIndex?: true;
};

/** The levels of the routing rule, in the order they are asked (the runtime's canon `model-routability.ts`). */
export type DecidingLevel = "off" | "allowed" | "account" | "blocked" | "nothing";

/**
 * A kind's two lists: the routable one in the order a call picks in, and the one never picked by itself; and the rows
 * the operator turned off for the kind, in neither.
 */
export type PurposeLists = {
  routable: PurposeListRow[];
  notRoutable: PurposeListRow[];
  /** The rows turned off for the kind: they serve nothing here, picked or not, until turned back on. */
  off?: PurposeListRow[];
  /** The operator placed at least one row. False is the default order, with nothing to reset. */
  customised: boolean;
};

export type PurposeAnswer = {
  providers: PurposeProvider[];
  /** The setting holds something a list cannot show as one pick. */
  custom?: true;
  /** Web search: the first search provider the operator placed in the routable list. */
  configured?: string;
  /** Web search: the search provider that answers first: the first in the routable list that can serve. */
  active?: string;
  /** Decision models, web search, images, video description, file transcription, spoken replies and embeddings: the kind's two lists, which the page draws. */
  lists?: PurposeLists;
};

export type ModelPurposes = {
  revision: number;
  purposes: Record<ModelPurpose, PurposeAnswer>;
  /**
   * Live voice's lists (routable model lists plan, phase 7): the providers a live call for an agent with no voice of its
   * own can start on, in order. Not a purpose: a provider's models are chosen on the purposes above.
   */
  liveVoice?: { lists: PurposeLists };
  /**
   * The installation's call mode (`agents.defaults.callMode`, voice routing phase 3): the mode of a call whose agent
   * has none of its own. Left out by a gateway from before it, and read then as chained.
   */
  callMode?: "chained" | "realtime";
  /**
   * Reading PDFs' lists (the routing experience, lane 3): the chat models the `pdf` tool reads a document with, in order,
   * for the PDFs list on the Vision tab. Not a purpose: the rows are chat models, on chat's own dispatch. A gateway from
   * before 4.0.29 leaves it out, and Vision then draws no PDFs list.
   */
  pdfReading?: { lists: PurposeLists };
  /**
   * Auto (runtime agents/auto-model/available.ts): `routable` says whether the rule lets Auto choose any chat model by
   * itself. While it is false Auto does not start, so the chat picker and the Auto pick switch do not offer it. Left
   * out by a gateway from before 4.0.29, or when its stores could not be read: then Auto is offered as before.
   */
  auto?: { routable: boolean };
};

export type ModelPurposesState = {
  purposes: ModelPurposes | null;
  loading: boolean;
  error: string | null;
  /** Ask again, as after a write. */
  refresh: () => Promise<void>;
};

/**
 * The runtime's answer, fetched once the gateway is connected, and again after
 * a config change (a pick, a provider connected elsewhere) or `refresh()`.
 * Every reader in the tab shares one copy and one request
 * (modelPurposesShared.ts).
 */
export function useModelPurposes(): ModelPurposesState {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const subscribe = useCallback((listener: () => void) => subscribePurposes(gateway, listener), [gateway]);
  const snapshot = useSyncExternalStore(subscribe, () => getPurposesSnapshot<ModelPurposes>(gateway));

  useEffect(() => retainPurposesReader<ModelPurposes>(gateway, connected), [gateway, connected]);

  const refresh = useCallback(async () => {
    if (!connected) return;
    await fetchPurposes<ModelPurposes>(gateway, true);
  }, [gateway, connected]);

  return { purposes: snapshot.purposes, loading: snapshot.loading, error: snapshot.error, refresh };
}
