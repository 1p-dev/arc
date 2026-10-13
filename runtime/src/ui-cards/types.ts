/**
 * UI cards, stage 1: the stored card (seam S2 in planning/ui-cards/BUILD.md)
 * and the signature of the collaborator this module codes against but does
 * not own: the canon catalogue's `validateCardStructure` (seam S1). Tests
 * inject a fake; boot wires the real one. Cards are their components: an
 * agent starts from an a2ui recipe and sends its own (DECISIONS 60).
 */

/**
 * One A2UI v0.9.1 component on the wire: FLAT. `component` names the
 * component and every other key is one of its props; children are a list of
 * ids (`["a", "b"]`) or one child repeated over a list (`{ componentId, path }`). The
 * `{ id, component: { Name: {...} } }` envelope was the v0.8 shape
 * (coordinator ruling, 2026-10-07, from the spike).
 */
export type A2UIComponent = {
  id: string;
  component: string;
  [prop: string]: unknown;
};

/** A card's component tree as the catalogue validates and the renderer draws it. */
export type CardSpec = {
  components: A2UIComponent[];
  root?: "root";
  /** Set by `validateCardStructure`; the A2UI version the spec is written in. */
  version?: string;
};

export type CardState = "open" | "pending" | "answered" | "closed";

/** A picture as the tools hand it out and a card's picture field takes it (seam S10). */
export type PictureHandle = { src: string };

/**
 * The a2ui recipe a stored card came from, by name. A card shown before
 * recipes carries one (DECISIONS 60): the migration kept the name it was
 * shown by, and the card is its stored components, frozen. A card an agent
 * filled from a recipe (`ui_show { recipe, data }`, DECISIONS 68) carries one
 * marked `filled`: it is the recipe's components over the agent's data, built
 * and kept like any card sent as components. A card an agent sends as its own
 * components carries none.
 */
export type CardRecipeRef = { name: string; filled?: true };

/**
 * The key `ui_show` took a card's name under before recipes (DECISIONS 60), the one place it is spelt. It lives on
 * only in transcripts written before them: the rebuild reads it to carry a migrated card through as stored
 * (`rebuild.ts`), and `ui_show` refuses a call that still passes it with the recipe to start from. The column the
 * cards were stored under by it, `template_json`, is gone from the store (DECISIONS 76).
 */
export const RETIRED_CARD_KEY = "template";

/**
 * The stored card, one row of `ui_instances`. A cache and a lock rebuilt from
 * the transcript: the `ui_show` tool-call entry (its arguments and its result)
 * and the answering user entry are the truth.
 */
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
  recipe?: CardRecipeRef;
  finalActions: string[];
  wait: boolean;
  round: number;
  revision: number;
  state: CardState;
  /** Reserved for channel projection (DECISIONS 40). */
  allowedSenders: string[] | null;
  /** Reserved: one open card per chat (DECISIONS 40). */
  chatPending: boolean;
  /** Reserved for the change feed (DECISIONS 14). */
  ownerAgentId: string | null;
  /** Reserved for the change feed (DECISIONS 14). */
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  answeredEntryId: string | null;
};

export type LocatedError = { path: string; message: string; hint?: string };

/** Seam S1: the canon catalogue's structural validator and normaliser. */
export type ValidateCardStructure = (
  input: unknown,
) => { ok: true; card: CardSpec } | { ok: false; errors: LocatedError[] };

/**
 * The catalogue's limits (seam S1 `LIMITS`), injected rather than restated:
 * the canon module is the one owner of these numbers.
 */
export type CardLimits = {
  maxComponents: number;
  maxDepth: number;
  maxRenderedNodes: number;
  maxListItems: number;
  maxVaultFields: number;
  maxActionNames: number;
  maxDataBytes: number;
  maxTextChars: number;
  maxLabelChars: number;
  maxFieldLabelChars: number;
};

/**
 * What a press sends beside the normal text parameters of the `agent` door or
 * the `chat.send` steer (seam S5). `idempotencyKey` is the one the composer
 * already uses for the turn; the runtime stamps it on the user row as
 * `clientMessageId`, which is how the row is matched back to the card.
 */
export type UiResponse = {
  uiId: string;
  round: number;
  revision: number;
  action: string;
  values?: Record<string, unknown>;
  /**
   * The pressed control's context, resolved by the surface against the row it sits in: which row's button was pressed
   * (a Shortlist on each product). Only the keys the card declared on that action (live check 2026-10-12, fault 2).
   */
  context?: Record<string, unknown>;
  idempotencyKey: string;
};

/** The marker's JSON body, as the agent reads it and as a rebuild parses it; `context` only when the press had one. */
export type UiResponseMarkerBody = {
  action: string;
  round: number;
  revision: number;
  values: Record<string, unknown>;
  context?: Record<string, unknown>;
};

/**
 * The two reserved actions every card answers without declaring them: `dismiss`
 * closes it without an answer, `reopen` opens an answered card again for a new
 * round. The canon owns the names (its `RESERVED_ACTIONS` refuses a card that
 * declares either).
 */
export { DISMISS_ACTION, REOPEN_ACTION } from "../canon/a2ui-chat-catalogue.mjs";
