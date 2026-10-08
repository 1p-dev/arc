/**
 * The stored card as the UI reads it (planning/ui-cards/BUILD.md S2), and the
 * engine messages that draw it. Pure types and one pure function: the chat
 * mount imports this file into the eager graph, so it carries no engine code.
 */
import { A2UI_VERSION, type A2uiMessage, type WireComponent } from "./engine";

/** The flat A2UI v0.9.1 wire shape: the type name is the value of `component`, the props sit beside it. */
export type CardSpec = { components: WireComponent[]; root?: "root" };

export type CardState = "open" | "pending" | "answered" | "closed";

export type CardRecord = {
  version: string;
  catalogue: string;
  uiId: string;
  sessionKey: string;
  projectId: string | null;
  title: string;
  summary?: string;
  spec: CardSpec;
  data: Record<string, unknown>;
  /**
   * The a2ui recipe a card shown before recipes was first shown from, by the name the migration kept (DECISIONS 60):
   * such a card is its stored components and heads itself. A card an agent sends carries none.
   */
  recipe?: { name: string };
  finalActions: string[];
  wait: boolean;
  round: number;
  revision: number;
  state: CardState;
  allowedSenders: string[] | null;
  chatPending: boolean;
  ownerAgentId: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  answeredEntryId: string | null;
};

/**
 * The three messages that put a card on its own surface: the surface id is the
 * card's. The data model is a copy: the engine writes a person's typing into
 * the object it is given, and the record is shared (the page's cache, every
 * mount of the card) and must read as the runtime sent it.
 */
export function cardMessages(card: Pick<CardRecord, "uiId" | "catalogue" | "spec" | "data">): A2uiMessage[] {
  return [
    { version: A2UI_VERSION, createSurface: { surfaceId: card.uiId, catalogId: card.catalogue } },
    { version: A2UI_VERSION, updateComponents: { surfaceId: card.uiId, components: card.spec.components } },
    cardData(card),
  ];
}

/** The message that gives a card's surface its data model, whole: on first draw, and again on each new revision. */
export function cardData(card: Pick<CardRecord, "uiId" | "data">): A2uiMessage {
  return { version: A2UI_VERSION, updateDataModel: { surfaceId: card.uiId, path: "/", value: structuredClone(card.data) } };
}
