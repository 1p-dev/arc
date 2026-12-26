/**
 * The stored card as the UI reads it (private-repo/1p/plans/ui-cards/details/build-seams.md S2), and the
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
  /** Set by `ui.cards.get` for a card with a vault field in a chat that takes no secret: the field takes no value. */
  secretsRefused?: boolean;
  /** Set by `ui.cards.get` for a card whose answer waits in the chat's queue: the card says so until it is sent. */
  answerWaits?: boolean;
  /**
   * Set by `ui.cards.get` for a card that offers files (a ChoicePicker with `displayStyle: "files"`): the workspace their
   * paths are in, where the agent's file tools put them, so the chat can open one in a tab beside it.
   */
  filesWorkspaceId?: string;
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
