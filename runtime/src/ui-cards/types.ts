/**
 * UI cards, stage 1: the stored card (seam S2 in planning/ui-cards/BUILD.md)
 * and the signatures of the two collaborators this module codes against but
 * does not own: the canon catalogue's `validateCardStructure` (seam S1) and
 * the templates lane's `expandTemplate` (seam S4). Tests inject fakes of both;
 * boot wires the real ones.
 */

/**
 * One A2UI v0.9.1 component on the wire: FLAT. `component` names the
 * component and every other key is one of its props; children are a list of
 * ids (`["a", "b"]`) or a template binding (`{ componentId, path }`). The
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

/** Which handle a filled picture came from: a fetched page's own, or a search result's. */
export type PictureOrigin = "preview" | "thumbnail" | "logo";

/**
 * A picture the runtime filled into a template card from the session's own
 * tool results (`ui-cards/pictures.ts`, DECISIONS 52): the field it went to
 * (a pointer into the template data), the page it belongs to, the handle and
 * where it came from.
 */
export type PictureFill = { path: string; url: string; picture: PictureHandle; from: PictureOrigin };

export type CardTemplateRef = {
  name: string;
  version: number;
  /** The template data as the agent gave it (after any patches): never the filled copy. */
  args: Record<string, unknown>;
  /** The pictures filled in from the session's tool results, so an update and a rebuild fill the same. */
  filled?: PictureFill[];
};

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
  template?: CardTemplateRef;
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

export type ExpandContext = {
  /** The catalogue's `LIMITS` (seam S1), which the expander caps against. */
  limits: CardLimits;
  sessionKey?: string;
  agentId?: string;
  projectId?: string | null;
  /**
   * The template version to expand: the one a card was shown with, when the
   * rebuild replays its `ui_show`. Absent, the current version. Only a saved
   * template keeps its earlier versions; a built-in expands from this build.
   */
  version?: number;
  /**
   * Expand a built-in template only, never a project's or a saved one: a
   * sandboxed agent's card. A saved view carries the operator's data, and a
   * card in a channel turn is sent to that chat.
   */
  builtinOnly?: boolean;
};

/** Seam S4: the templates lane's expander. Deterministic for a template version. */
export type ExpandTemplate = (
  name: string,
  data: Record<string, unknown>,
  ctx: ExpandContext,
) =>
  | {
      ok: true;
      spec: CardSpec;
      data: Record<string, unknown>;
      finalActions: string[];
      wait: boolean;
      title?: string;
      /** The template version that expanded, for the stored `template` reference. */
      version?: number;
    }
  | { ok: false; errors: LocatedError[] };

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
  idempotencyKey: string;
};

/** The marker's JSON body, as the agent reads it and as a rebuild parses it. */
export type UiResponseMarkerBody = {
  action: string;
  round: number;
  revision: number;
  values: Record<string, unknown>;
};

/**
 * The two reserved actions every card answers without declaring them: `dismiss`
 * closes it without an answer, `reopen` opens an answered card again for a new
 * round. The canon owns the names (its `RESERVED_ACTIONS` refuses a card that
 * declares either).
 */
export { DISMISS_ACTION, REOPEN_ACTION } from "../canon/a2ui-chat-catalogue.mjs";
