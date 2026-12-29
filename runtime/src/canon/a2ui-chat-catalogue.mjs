// ---------------------------------------------------------------------------
// The Player One chat card catalogue: what an agent may put in a card, and the one
// structural check every card passes before it is stored or drawn.
//
// A card is A2UI v0.9.1 (private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md section 2): a flat list of
// components joined by id references, with exactly one component called
// `root`. This module owns the facts three parties must agree on and none of
// them may restate:
//
//   - the runtime's `ui_show` tool, which refuses an invalid card with the
//     located errors this file produces, and stores the normalised one;
//   - the UI renderer, which draws only the components, props, icons and tones
//     listed here, through an alias onto this same file;
//   - the generated `ui-cards` skill, built from this file so that what agents
//     are taught cannot drift from what the renderer draws.
//
// ZERO IMPORTS, ON PURPOSE. The UI bundles it, the runtime imports it, and the
// skill generator runs it under plain node, so it must load anywhere with no
// resolver, no `node:` module and no package. Types live in the `.d.mts`
// beside it, the way `flowdown/entry-point-schema.mjs` is consumed.
//
// WHAT THE OFFICIAL v0.9.1 DEFINITIONS SETTLE. The vendored schemas under
// `./a2ui/` (see `a2ui/SOURCE.md`) define a component as a FLAT object:
// `{ "id": "x", "component": "Text", "text": "..." }`, the props beside the id
// and the type name as the string value of `component`. The nested spelling
// `{ "id": "x", "component": { "Text": { "text": "..." } } }` is the v0.8 form,
// and it is what the first draft of seam S1 described; the spike proved the
// flat shape against the engine's v0.9 processor and the coordinator ruled on
// it (2026-10-07). This module stores and returns the flat form, because that
// is what the vendored schemas validate and what the engine renders, and it
// refuses the nested spelling the way it refuses the rest of the v0.8 form
// (`surfaceUpdate`, `beginRendering`, `explicitList`): with a hint naming the
// v0.9.1 shape, because the model fluency study (MODEL-FLUENCY.md) found that
// leakage is the commonest failure and a silent fix would hide it.
//
// WHAT THE ENGINE CANNOT EXPRESS AND THIS FILE THEREFORE OWNS. A2UI has no
// way to say "this prop must be bound and never literal". `VaultField.value`
// is that prop (kind `binding`, under `/__vault/<name>` only), and the rule is
// enforced here and by the renderer reading this file, never by the schema.
//
// WHAT IS DROPPED OR FIXED SILENTLY, AND WHY (STANDARDS-RESEARCH.md):
//   - `theme`, anywhere: Player One draws cards in its own style.
//   - `validationRegexp` and any check that calls `regex`: ReDoS in every
//     published renderer (A2UI #2292). The `regex` function is not registered.
//   - `openUrl` and every `functionCall` action: CVE-2026-10032 (stored XSS
//     through `javascript:` URLs). Links go through the `Link` component
//     and a Card's page (`href`), on one allow-list (`isAllowedLinkHref`).
//   - a `TextField` with `variant: "obscured"` is REFUSED, not fixed: a secret
//     typed into a plain field would reach the model. `VaultField` exists for
//     that, and its value can only ever be a `/__vault/<name>` binding; a
//     secret of several lines is a `VaultField` with `variant: "longText"`.
//   - the Button `label` / `icon` / `iconEnd` shorthand is compiled into the
//     standard `child` form, an icon-only button gets an accessibility label
//     from its icon, the bare `{call, args, message}` check spelling the
//     protocol document itself uses is lifted into `{condition, message}`,
//     a function call's `returnType` is filled from the function, and the
//     version string is set. The tool contract calls these auto-fixable slips.
//
// Errors are located: `path` is a JSON pointer into the INPUT as the caller
// sent it, `message` says what is wrong, `hint` says what to write instead,
// with a nearest-match suggestion for an unknown component, prop or icon. At
// most eight come back, because a model fixes a short list and ignores a long
// one. The function never throws for any input: a card is untrusted model
// output, and a validator that throws on a structure bomb is a validator that
// takes the tool down.
// ---------------------------------------------------------------------------

export const A2UI_VERSION = "v0.9.1";
export const CATALOGUE_ID = "player-one-chat";
export const CATALOGUE_VERSION = 1;

/** The caps every card is held to. Owned here; nothing else states a number. */
export const LIMITS = Object.freeze({
  maxComponents: 120,
  maxDepth: 12,
  maxRenderedNodes: 400,
  maxListItems: 100,
  // A form can ask for several credentials at once;
  // eight leaves room for that.
  maxVaultFields: 8,
  maxActionNames: 20,
  // Room for what people really write in a card: a long email's body, a document to check before it goes
  // (operator, 2026-11-07: "remove silly limitations"; were 32768 bytes and 4000 characters).
  maxDataBytes: 262144,
  maxTextChars: 100000,
  maxLabelChars: 80,
  // A choice's value is never shown: a file chip's is its workspace path, and generated files have long names
  // (operator, 2026-11-07: a generated picture's path was refused at 80).
  maxOptionValueChars: 1024,
  // A form field's label is a question ("Which of these should I book for
  // you, and should I use the company card?"), and the forms agents write
  // run long; buttons, badges, options and tabs stay at maxLabelChars.
  maxFieldLabelChars: 400,
});

/** The tone vocabulary shared by Text, Badge, Button, Icon-bearing facts and options. */
export const TONES = Object.freeze(["neutral", "brand", "success", "warning", "danger", "info"]);

/**
 * The 49 icons an agent may name, as lucide icon names (the renderer draws
 * them through `lucide-react`; `a2ui-chat-catalogue.test.ts` pins each one to
 * an icon the installed package ships). Navigation, actions, status and the
 * domains the a2ui recipes cover. Nothing here is Player One chrome.
 */
export const ICONS = Object.freeze([
  // Navigation
  "arrow-left",
  "arrow-right",
  "arrow-up",
  "arrow-down",
  "chevron-left",
  "chevron-right",
  "chevron-down",
  "external-link",
  // Actions
  "check",
  "x",
  "plus",
  "minus",
  "search",
  "refresh-cw",
  "copy",
  "download",
  "share-2",
  "send",
  "trash-2",
  "pencil",
  "settings",
  "filter",
  // Status and feedback
  "info",
  "circle-alert",
  "triangle-alert",
  "circle-check",
  "clock",
  "bell",
  "star",
  "heart",
  "sparkles",
  "thumbs-up",
  "thumbs-down",
  "flag",
  // Things the recipes show
  "calendar",
  "map-pin",
  "mail",
  "phone",
  "user",
  "users",
  "home",
  "globe",
  "file-text",
  "image",
  "tag",
  "shopping-cart",
  "plane",
  "bed",
  "utensils",
]);

/**
 * Icons reserved for Player One's own chrome: the vault badge on a VaultField, the
 * lock on an answered card, payment and security marks. A card that could
 * draw them could imitate the chrome that tells a user a field is safe, so a
 * card never may. Lucide names, like ICONS, and pinned to the package the
 * same way.
 */
export const RESERVED_ICONS = Object.freeze([
  "lock",
  "lock-open",
  "lock-keyhole",
  "lock-keyhole-open",
  "unlock",
  "key",
  "key-round",
  "key-square",
  "shield",
  "shield-check",
  "shield-alert",
  "shield-ban",
  "shield-off",
  "shield-x",
  "shield-question",
  "shield-ellipsis",
  "shield-plus",
  "shield-minus",
  "shield-half",
  "credit-card",
  "wallet",
  "wallet-cards",
  "wallet-minimal",
  "banknote",
]);

/**
 * The pure functions the engine registers, by name: the v0.9.1 basic
 * catalogue's set minus `regex` (ReDoS, A2UI #2292) and `openUrl`
 * (CVE-2026-10032). Every one is a pure function of its arguments, which is
 * why a call in a bound property (run with no user gesture, A2UI #2296) is
 * harmless here.
 */
export const FUNCTIONS = Object.freeze([
  "required",
  "length",
  "numeric",
  "email",
  "formatString",
  "formatNumber",
  "formatCurrency",
  "formatDate",
  "pluralize",
  "and",
  "or",
  "not",
]);

/** What each registered function returns. Filled into a call that omits `returnType`. */
const FUNCTION_RETURN_TYPES = Object.freeze({
  required: "boolean",
  length: "boolean",
  numeric: "boolean",
  email: "boolean",
  and: "boolean",
  or: "boolean",
  not: "boolean",
  formatString: "string",
  formatNumber: "string",
  formatCurrency: "string",
  formatDate: "string",
  pluralize: "string",
});

/** A component id: a letter, then letters, digits, underscore or hyphen, at most 64 characters. */
export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** An action name: a lowercase letter, then letters, digits, underscore or hyphen, at most 40 characters. */
export const ACTION_NAME_PATTERN = /^[a-z][A-Za-z0-9_-]{0,39}$/;

/** The close-without-answer every card already has. */
export const DISMISS_ACTION = "dismiss";

/** The operator's change of mind on an answered card: it opens again for a new round. */
export const REOPEN_ACTION = "reopen";

/**
 * Action names a card may not declare: `ui_response` is the marker the answer
 * path writes, `dismiss` is the close-without-answer every card already has,
 * `reopen` is the change of mind every answered card already has, and `__*`
 * (any name starting with two underscores) is kept for the platform.
 */
export const RESERVED_ACTIONS = Object.freeze(["ui_response", DISMISS_ACTION, REOPEN_ACTION, "__*"]);

/**
 * Where a VaultField's value must bind: `/__vault/<name>`, where `<name>` is a
 * vault credential name in the grammar `vault/user-prompt-credentials.ts`
 * enforces (`USER_PROMPT_CREDENTIAL_NAME_RE`: alphanumeric first, then
 * letters, digits, dot, dash, underscore, at most 128). This file cannot
 * import that module, so `a2ui-chat-catalogue.test.ts` pins the two together.
 */
const VAULT_NAME_SOURCE = "[a-z0-9][a-z0-9._-]{0,127}";
export const VAULT_PATH_PATTERN = new RegExp(`^\\/__vault\\/${VAULT_NAME_SOURCE}$`, "i");
/** The same grammar on its own, for `VaultField.persist.name`. */
export const VAULT_NAME_PATTERN = new RegExp(`^${VAULT_NAME_SOURCE}$`, "i");

/** The vault's item kinds (`vault/types.ts` VAULT_ITEM_KINDS), for `VaultField.kind` and `persist.kind`; pinned there by the test. */
const VAULT_ITEM_KINDS = Object.freeze([
  "secret-text",
  "secure-note",
  "api-key",
  "private-key",
  "certificate",
  "password",
  "oauth-bundle",
  "credential-bundle",
]);

/**
 * The vault kinds whose secrets span lines: a PEM key, a certificate, a
 * credential file. A VaultField of one of them takes the long shape unless the
 * card asks for `variant: "shortText"` (coordinator ruling, 2026-10-20), so a
 * key no longer loses its line breaks because the variant was left out.
 */
export const VAULT_LONG_TEXT_KINDS = Object.freeze(["private-key", "certificate", "credential-bundle"]);

/**
 * Does this VaultField take its secret in the long shape (paste or file, every
 * line kept)? Its `variant` when it names one, else its own `kind`. The kind
 * its `persist` block saves the capture as does not decide: the platform's own
 * forms file a one-line OAuth client secret as a `credential-bundle` there.
 * The renderer draws the field by this, so a card stored before the ruling
 * takes it too.
 */
export function vaultFieldTakesLongText(field) {
  if (!field || typeof field !== "object") {
    return false;
  }
  if (field.variant === "longText" || field.variant === "shortText") {
    return field.variant === "longText";
  }
  return VAULT_LONG_TEXT_KINDS.includes(field.kind);
}

/**
 * The protocols a Link may open, and the only ones a picture or a sound may
 * load from. `tel:` dials (DECISIONS 67, the places' Call): like `mailto:` it
 * hands an address to the reader's own app, and runs nothing in the page.
 */
export const LINK_PROTOCOLS = Object.freeze(["https:", "mailto:", "tel:"]);
export const MEDIA_PROTOCOLS = Object.freeze(["https:"]);

const RETURN_TYPES = Object.freeze(["string", "number", "boolean", "array", "object", "any", "void"]);
const MAX_ERRORS = 8;
const MAX_PATH_CHARS = 256;
/**
 * An index into a list, as the browser's engine reads one: 0, or a figure with no leading 0. `01`, `0x1`, `1e0`, `-0`
 * and `1.` name no item, where `Number()` would have read some of them as one, so the canon checked a file the browser
 * never drew.
 */
const LIST_INDEX = /^(0|[1-9]\d*)$/;
/** One segment of a binding path: letters and digits in any script, `_`, `-` and `.`; never `.` or `..` alone. */
const PATH_SEGMENT = /^[\p{L}\p{M}\p{N}_.-]+$/u;
const MAX_EXPRESSION_DEPTH = 12;
const MAX_CONTEXT_KEYS = 32;
const MAX_TABS = 8;
const MAX_STEPS = 20;
const MAX_CHOICE_CARDS = 12;
const MAX_SEGMENTS = 8;
const DATA_MAX_DEPTH = 32;
/** 64 (ID_PATTERN) minus the longest generated suffix, `__content`. */
const MAX_SHORTHAND_BUTTON_ID = 55;

/** The keys that reach `Object.prototype` when a plain object is merged. Never accepted anywhere. */
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** The v0.8 envelope keys, each with the v0.9.1 form a model should write instead. */
const V08_KEYS = Object.freeze({
  surfaceUpdate: 'v0.9.1 has no surfaceUpdate: send { "components": [ { "id": "root", "component": "Column", ... } ] }',
  beginRendering: "v0.9.1 has no beginRendering: the component with id root is rendered as soon as it is defined",
  explicitList:
    'v0.9.1 children are a plain array of ids or a template: "children": ["a", "b"] or { "componentId": "row", "path": "/items" }',
  componentProperties: 'v0.9.1 components are flat: { "id": "x", "component": "Text", "text": "..." }',
  componentUpdate: 'v0.9.1 has no componentUpdate: send { "components": [ ... ] }',
  dataModelUpdate: 'v0.9.1 has no dataModelUpdate: pass the data model as "data"',
});

// ── The catalogue ──────────────────────────────────────────────────────────

/** @param {string} kind @param {Record<string, unknown>} [more] */
function p(kind, more) {
  return Object.freeze({ kind, ...more });
}

const accessibility = p("object");
const weight = p("number");
const checks = p("checks");
const tone = p("enum", { enum: TONES });
const label = p("string", { bindable: true, max: LIMITS.maxLabelChars });
const requiredLabel = p("string", { required: true, bindable: true, max: LIMITS.maxLabelChars });
/** An input component's label: the question it asks, held to maxFieldLabelChars. */
const fieldLabel = p("string", { bindable: true, max: LIMITS.maxFieldLabelChars });
const requiredFieldLabel = p("string", { required: true, bindable: true, max: LIMITS.maxFieldLabelChars });
/** The props every input component carries (coordinator ruling, 2026-10-08): must it be filled, and the helper text under its label. */
const isRequired = p("boolean");
const fieldDescription = p("string", { bindable: true, max: LIMITS.maxTextChars });
const placeholder = p("string", { max: LIMITS.maxFieldLabelChars });
const icon = p("enum", { enum: ICONS });
const childList = p("children", { required: true });
const singleChild = p("child", { required: true });
const justify = p("enum", {
  enum: ["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"],
});
const align = p("enum", { enum: ["start", "center", "end", "stretch"] });

/** Props every component carries, from `common_types.json` and the basic catalogue's common block. */
const COMMON_PROPS = Object.freeze({ accessibility, weight });

/** The most characters a Mark carries: an airline's code ("BA"), a brand's or a person's initials ("JdV"). */
export const MARK_MAX_CHARS = 3;

/**
 * The most columns a Table takes (DECISIONS 86): a league's position, team and
 * six figures. Past it a row is a record too wide to compare at a glance, even
 * stacked on a phone; the refusal says to keep the columns that decide.
 */
const MAX_TABLE_COLUMNS = 8;
/** The longest key a Table column reads its cells under. */
const TABLE_KEY_MAX_CHARS = 40;
/** A Table column's key: a field name in each row (`pts`, `2024`), never a path; the prototype's keys are refused apart. */
const TABLE_KEY_PATTERN = new RegExp(`^[A-Za-z0-9_][A-Za-z0-9_-]{0,${TABLE_KEY_MAX_CHARS - 1}}$`);
/** Where a Table column's cells sit; a column whose cells are all numbers reads to the end when it names none. */
const TABLE_ALIGNS = Object.freeze(["start", "end", "center"]);

/** A Chart's five kinds (DECISIONS 92; D-1204): single bars, line, grouped bars, 100% stacked bars, sparkline. */
export const CHART_KINDS = Object.freeze(["bar", "line", "groupedBar", "stackedBar", "sparkline"]);
/**
 * The most points a Chart draws, by kind (DECISIONS 92; D-1204): a dozen bars still read at a glance at a phone's
 * width with a value on each; a line is a trend, two months by day or five years by month; grouped bars cap at 8
 * categories (up to 32 bars across 4 series); 100% stacked bars at 12 rows; sparklines at 30 points. A refusal, never
 * a cut, written in the card or bound to the data (lanes/choice-cap.md).
 */
export const CHART_MAX_POINTS = Object.freeze({
  bar: 12,
  line: 60,
  groupedBar: 8,
  stackedBar: 12,
  sparkline: 30,
});
/** The most series a multi-series Chart draws, by kind (D-1204). */
export const CHART_MAX_SERIES = Object.freeze({
  line: 2,
  groupedBar: 4,
  stackedBar: 5,
});
/** A Chart point's label: a category or a moment ("Groceries", "Week 3", "12 Oct"), short enough to sit by its bar. */
const CHART_LABEL_MAX_CHARS = 40;
/** A Chart's unit: a currency sign before the figures ("£"), anything else after them ("%", "kg", "votes"). */
const CHART_UNIT_MAX_CHARS = 12;
/**
 * A series' name in a multi-series chart's legend ("This year", "Direct", "Web"): short, so legend entries stay
 * compact on a narrow chat pane.
 */
const CHART_SERIES_MAX_CHARS = 20;

/** OrgChart caps (T-1204 / D-1204): top-down hierarchy trees up to 4 levels, 30 nodes, 12 children per parent. */
export const ORG_CHART_MAX_DEPTH = 4;
export const ORG_CHART_MAX_NODES = 30;
export const ORG_CHART_MAX_CHILDREN = 12;
export const ORG_CHART_BADGE_MAX_CHARS = 24;

/** Flow caps and vocabularies (T-1204 / D-1204): directed stage-and-arrow diagrams. */
export const FLOW_MAX_NODES = 16;
export const FLOW_MAX_EDGES = 28;
export const FLOW_NODE_LABEL_MAX_CHARS = 48;
export const FLOW_NODE_SUBLABEL_MAX_CHARS = 72;
export const FLOW_EDGE_LABEL_MAX_CHARS = 32;
export const FLOW_NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const FLOW_NODE_STATUSES = Object.freeze(["todo", "active", "done", "error", "skipped"]);
export const FLOW_EDGE_STYLES = Object.freeze(["solid", "dashed"]);
export const FLOW_DIRECTIONS = Object.freeze(["lr", "tb"]);

/** Timeline caps (T-1204 / D-1204): horizontal duration bars, milestones and a today reference line. */
export const TIMELINE_MAX_ROWS = 24;
export const TIMELINE_MAX_MILESTONES = 8;
export const TIMELINE_LABEL_MAX_CHARS = 48;
export const TIMELINE_SUBLABEL_MAX_CHARS = 48;
export const TIMELINE_GROUP_MAX_CHARS = 32;
export const TIMELINE_MILESTONE_LABEL_MAX_CHARS = 32;
export const TIMELINE_TODAY_LABEL_MAX_CHARS = 24;
export const TIMELINE_UNIT_MAX_CHARS = 16;
const TIMELINE_TODAY_MAX_CHARS = 32;

/**
 * The most files a ChoicePicker with `displayStyle: "files"` offers (the files an agent prepared, as Gmail's compose
 * shows its attachments): an email rarely carries more, and ten chips with a name and a size still read at a glance at
 * a phone's width, in about four rows. Past it, the files go zipped into one or across two cards. A refusal, never a
 * cut, written in the card or bound to the data; the kept list is held to it too.
 */
export const FILE_CHIPS_MAX = 10;
/**
 * The longest word an answered card reads as (`Button.doneLabel`): "Sent", "Booked", "Review requested". It takes the
 * button's place once the button's press answers the card, and the tag's in the card's head beside the title, so it
 * is a word or two, never a sentence.
 */
export const DONE_LABEL_MAX_CHARS = 24;
/**
 * Where a list of files binds its kept list: a plain pointer, since the answer names the list by it (`attachments/kept:`
 * and `attachments/kept removed:`), so no prose, no space, no format character and no dot segment can make a line of
 * the answer read as another.
 */
const FILE_KEPT_PATH = /^(?:\/[A-Za-z0-9_-]{1,40}){1,6}$/;
/**
 * What a file's path, and so its name, may not hold: what draws as nothing or as space, so that a chip could show a
 * name that is not its file's ("q3.pdf" padded out past "payroll.xlsx" with Hangul fillers): control, format, line and
 * paragraph separator characters, default-ignorable code points (tags, variation selectors, fillers, U+034F, U+180E),
 * the braille blank, every space but the plain one (a no-break, em, narrow or ideographic space draws as a space and
 * is another name), and a run of spaces. Letters that only look alike across scripts (a Cyrillic "а" for a Latin "a")
 * pass: telling them apart needs Unicode's confusables table, which the canon does not carry.
 */
const FILE_NAME_HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}| {2,}/u;
/** A file's description is its size: a figure and a unit, "240 KB", "1,5 MB", "812 B", at most 12 characters. */
const FILE_SIZE = /^\d{1,4}(?:[.,]\d{1,2})? ?(?:B|bytes|[kKMGT]i?B)$/;
const FILE_SIZE_MAX_CHARS = 12;

/**
 * The 35 components: the 13 standard ones Player One keeps (with its changes), the
 * 10 of its own, the 7 added after the demo reviews, the 2 added because a
 * recipe could not be composed without them (DECISIONS 61), the Mark the
 * demo's flights needed (DECISIONS 67), the Table round 32 of the steering
 * runs could not compose (DECISIONS 86) and the Chart that figures in tiles
 * could not draw (DECISIONS 92). For each prop: its
 * kind, whether it is required, whether a `{ "path": ... }` binding may stand
 * in for the literal, its enum, and its cap (characters for a string, items
 * for a list). A standard prop keeps its standard name and enum.
 */
export const COMPONENTS = Object.freeze({
  // ── Standard, with Player One's changes ─────────────────────────────────────
  Text: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      text: p("string", { required: true, bindable: true, max: LIMITS.maxTextChars }),
      // `overline` is Player One's: the small label above a title. Heading sizes are
      // capped by the renderer so a card never shouts in a chat.
      variant: p("enum", { enum: ["h1", "h2", "h3", "h4", "h5", "caption", "body", "overline"] }),
      tone,
      maxLines: p("number"),
    }),
    children: "none",
  }),
  Icon: Object.freeze({
    // A literal name only: a bound name cannot be held to the allow-list here,
    // and the allow-list is the point.
    props: Object.freeze({ ...COMMON_PROPS, name: p("enum", { required: true, enum: ICONS }) }),
    children: "none",
  }),
  Row: Object.freeze({
    props: Object.freeze({ ...COMMON_PROPS, children: childList, justify, align }),
    children: "list",
  }),
  Column: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      children: childList,
      justify,
      align,
      // The root's only (`checkComposeFields`): the card's head leaves its title out, as a mail client's compose window
      // draws none over its To and Subject. The title still names the card's tab and its answer; the summary stays.
      hideTitle: p("boolean"),
    }),
    children: "list",
  }),
  List: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      children: childList,
      direction: p("enum", { enum: ["vertical", "horizontal"] }),
      align,
    }),
    children: "list",
  }),
  Card: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      child: singleChild,
      // DECISIONS 74: the page the card is about (a hotel, a product, a place, a fare, an article), so the whole
      // card opens it; Link's allow-list, checked here when literal and by the renderer when bound. Refused on a
      // choice's option and on a card that holds an input (`checkCardLinks`), where a press already means something.
      href: p("string", { bindable: true, max: 2048 }),
    }),
    children: "single",
  }),
  Divider: Object.freeze({
    props: Object.freeze({ ...COMMON_PROPS, axis: p("enum", { enum: ["horizontal", "vertical"] }) }),
    children: "none",
  }),
  Button: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      // `child` is required in the stored form; the shorthand below supplies it.
      child: p("child"),
      action: p("action", { required: true }),
      variant: p("enum", { enum: ["default", "primary", "borderless"] }),
      checks,
      tone,
      busy: p("boolean", { bindable: true }),
      // What the card reads as once this button's press answers it ("Sent"), in place of the pressed button's "Done"
      // and the head's "Answered"; literal, one line (`checkDoneLabels`, `readDoneLabels`).
      doneLabel: p("string", { max: DONE_LABEL_MAX_CHARS }),
      // What the button reads as once the person has changed any field from what the card drew ("Review changes"),
      // its own label again when every field is back; literal, one line (`checkDoneLabels`, `readEditableFieldPaths`).
      changedLabel: p("string", { max: DONE_LABEL_MAX_CHARS }),
      // The path of a TextField for the person's notes on this press ("/notes"), operator 2026-11-07: what is written
      // there is no change for `changedLabel`, and while no other field has changed the press needs it written, so a
      // "Suggest changes" says what to change. Literal (`checkNotesFields`, `readNotesFields`).
      notes: p("string", { max: 200 }),
      // The shorthand, compiled away before storage.
      label,
      icon,
      iconEnd: icon,
    }),
    children: "single",
  }),
  TextField: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: requiredFieldLabel,
      description: fieldDescription,
      required: isRequired,
      placeholder,
      value: p("string", { bindable: true, max: LIMITS.maxTextChars }),
      // `obscured` is gone: secrets go in a VaultField. `markdown` is several lines edited as formatted text (bold,
      // italic, lists, links kept); the value is Markdown, so a bound value is written and answered as Markdown.
      variant: p("enum", { enum: ["shortText", "longText", "markdown", "number"] }),
      // Where the label is drawn: over the field (the default), inside it before the text in the muted tone (a mail
      // client's To, one line only), or for screen readers alone (a message's body under its To and Subject). It is
      // the field's name in every style (`checkComposeFields`).
      labelStyle: p("enum", { enum: ["above", "inline", "hidden"] }),
      // Starts closed behind a link inside the box of the one-line TextField before it, at the box's end, which opens
      // it (an email's Cc and Bcc in its To line, operator 2026-11-07): optional, its label written in the card
      // (`readCollapsedFields`, `checkComposeFields`).
      collapsed: p("boolean"),
      checks,
    }),
    children: "none",
  }),
  CheckBox: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: requiredFieldLabel,
      description: fieldDescription,
      required: isRequired,
      value: p("boolean", { required: true, bindable: true }),
      checks,
    }),
    children: "none",
  }),
  ChoicePicker: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: fieldLabel,
      description: fieldDescription,
      required: isRequired,
      options: p("object", { required: true, bindable: true, max: LIMITS.maxListItems }),
      value: p("object", { required: true, bindable: true, max: LIMITS.maxListItems }),
      variant: p("enum", { enum: ["multipleSelection", "mutuallyExclusive"] }),
      // `files`: the files an agent prepared, each a chip the person may open or remove, never add to (`checkFileChips`).
      displayStyle: p("enum", { enum: ["checkbox", "chips", "files"] }),
      filterable: p("boolean"),
      allowCustom: p("boolean"),
      min: p("number"),
      max: p("number"),
      checks,
    }),
    children: "none",
  }),
  Slider: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: fieldLabel,
      description: fieldDescription,
      required: isRequired,
      min: p("number"),
      max: p("number", { required: true }),
      value: p("number", { required: true, bindable: true }),
      checks,
    }),
    children: "none",
  }),
  DateTimeInput: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: fieldLabel,
      description: fieldDescription,
      required: isRequired,
      value: p("string", { required: true, bindable: true, max: LIMITS.maxLabelChars }),
      enableDate: p("boolean"),
      enableTime: p("boolean"),
      // Any string: the official schema's overlapping `oneOf` of date formats
      // fails a strict validator for every literal date, so the renderer
      // parses these and this check only holds them to being strings.
      min: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
      max: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
      checks,
    }),
    children: "none",
  }),
  // ── Player One's own ─────────────────────────────────────────────────────────
  Badge: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: requiredLabel,
      // Bindable (coordinator ruling, 2026-10-08): the status card's live pill
      // moves from Running to Done through ui_update, and each finding, place
      // or event carries its own pill colour from the data.
      tone: p("enum", { enum: TONES, bindable: true }),
      busy: p("boolean", { bindable: true }),
      icon,
    }),
    children: "none",
  }),
  ChoiceCards: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: fieldLabel,
      options: p("object", { required: true, bindable: true, max: MAX_CHOICE_CARDS }),
      value: p("object", { bindable: true, max: MAX_CHOICE_CARDS }),
      variant: p("enum", { enum: ["multipleSelection", "mutuallyExclusive"] }),
      columns: p("number"),
      readOnly: p("boolean", { bindable: true }),
      // When present the selection footer carries this as its primary action
      // and the event context carries the selection (DECISIONS 28).
      action: p("action"),
      // A one-tap question (DECISIONS 67, amending 28): the tap on an option
      // answers with `action`, and there is no footer. Only for one pick, on a
      // card that holds no other input; `checkChoiceAnswers` refuses the rest.
      autoSubmit: p("boolean"),
      // A button under each column of the table above (DECISIONS 67, the
      // demo's compare): one labelled button per option, in the last of
      // `columns` equal columns (the table's own count, its label column
      // among them), each press answering with `action` and that option.
      layout: p("enum", { enum: ["columns"] }),
      chooseLabel: label,
      prompt: label,
      // Fewest and most picks, with multipleSelection.
      min: p("number"),
      max: p("number"),
      // A row template child (coordinator grant, 2026-10-08): `{ componentId, path }` over a list as long as
      // `options`, drawn inside each option in place of its own fields, so a selector can draw any row (the
      // flights grid, a stay with its strip of pictures); the options still carry each pick's value and title.
      // One that draws only links and buttons goes under the option's own fields instead (`childrenOnlyControls`).
      children: p("children"),
      // A row's detail (DECISIONS 67, the demo's places: a place's hours and its
      // Menu, Map and Call): `{ componentId, path }` over a list as long as
      // `options`, bound to each option as the row template is, unfolding under
      // the picked row and closing when another is picked. Rows only, one pick.
      detail: p("children"),
      // A question's answer (DECISIONS 88, the quiz skill): `{ answer, note? }`, the right option's value (a list with
      // multipleSelection) and one line on why, drawn on the card once the person picks and never before; the agent
      // keeps the score. Literal or bound whole; `checkChoiceReveal` and `checkBoundLists` hold it to the options.
      reveal: p("object", { bindable: true }),
    }),
    children: "list",
  }),
  Stepper: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      steps: p("object", { required: true, bindable: true, max: MAX_STEPS }),
      current: p("number", { bindable: true }),
      // DECISIONS 67: the steps across (the default) or down the card as a
      // checklist, the status card's phases with a tick for each one done.
      direction: p("enum", { enum: ["horizontal", "vertical"] }),
      // DECISIONS 67: the share done, from 0 to 1, drawn as a thin bar above
      // the steps; bound, ui_update moves it. `readStepProgress` reads it.
      progress: p("number", { bindable: true }),
    }),
    children: "none",
  }),
  Grid: Object.freeze({
    // Columns are container-driven; `columns` is the most the container may use.
    props: Object.freeze({ ...COMMON_PROPS, children: childList, columns: p("number") }),
    children: "list",
  }),
  FactList: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      facts: p("object", { required: true, bindable: true, max: LIMITS.maxListItems }),
      columns: p("number"),
    }),
    children: "none",
  }),
  Link: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      // A literal href is checked here; a bound one is checked by the renderer
      // with `isAllowedLinkHref` before it is opened. Opened on click, never on render.
      href: p("string", { required: true, bindable: true, max: 2048 }),
      label,
      icon,
    }),
    children: "none",
  }),
  ConfirmField: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: requiredFieldLabel,
      description: fieldDescription,
      required: isRequired,
      value: p("boolean", { bindable: true }),
      confirmLabel: label,
      denyLabel: label,
      checks,
    }),
    children: "none",
  }),
  KeyValueField: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: requiredFieldLabel,
      description: fieldDescription,
      required: isRequired,
      placeholder,
      value: p("object", { bindable: true, max: LIMITS.maxListItems }),
      keys: p("object", { max: LIMITS.maxListItems }),
      allowCustomKeys: p("boolean"),
      checks,
    }),
    children: "none",
  }),
  VaultField: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: requiredFieldLabel,
      value: p("binding", { required: true }),
      kind: p("enum", { enum: VAULT_ITEM_KINDS }),
      description: fieldDescription,
      required: isRequired,
      // A form's secret field takes a placeholder too.
      placeholder,
      // TextField's own words for the shape of the text. `longText` is a secret
      // of several lines (a private key, a certificate, a credential file): a
      // one-line password input drops a pasted value's line breaks, which runs
      // a PEM key's BEGIN and END lines into its body. The renderer takes it by
      // paste or from a chosen file, keeps it byte for byte and never draws it.
      // Left out, a field of a VAULT_LONG_TEXT_KINDS kind is long
      // (`vaultFieldTakesLongText`).
      variant: p("enum", { enum: ["shortText", "longText"] }),
      disablePasswordManager: p("boolean"),
      // The "Save permanently" offer: what the vault stores the capture under.
      persist: p("object"),
    }),
    children: "none",
  }),
  FormFlow: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      children: childList,
      action: p("action", { required: true }),
      title: label,
      description: fieldDescription,
      submitLabel: label,
      skipLabel: label,
      allowSkip: p("boolean"),
      autoSubmit: p("boolean"),
      // DECISIONS 67: a title per step, in the order of `children`, drawn in the
      // head's line ("Step 1 of 3 · Account"); literal, a step's name.
      steps: p("object", { max: MAX_STEPS }),
    }),
    children: "list",
  }),
  // ── Added after the demo reviews ───────────────────────────────────────
  Disclosure: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      summary: requiredLabel,
      child: singleChild,
      open: p("boolean", { bindable: true }),
    }),
    children: "single",
  }),
  SortableList: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      children: childList,
      value: p("object", { bindable: true, max: LIMITS.maxListItems }),
      readOnly: p("boolean", { bindable: true }),
      label: fieldLabel,
    }),
    children: "list",
  }),
  CardStack: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      children: childList,
      // The other side of each card (DECISIONS 88, flashcards): `{ componentId, path }` over the faces' own list, the
      // side a press turns the opened card to. With an action and `value` bound, the person marks each card knew it or
      // not yet (`checkDeckBacks`).
      back: p("children"),
      choose: p("boolean", { bindable: true }),
      // With `choose`, the chosen card's value (a string); on a deck that turns over, the person's marks, knew or
      // not-yet by each card's value (`readDeckMarks`), carried by the deck's action. Never written in the card.
      value: p("object", { bindable: true }),
      action: p("action"),
      label: fieldLabel,
    }),
    children: "list",
  }),
  Tabs: Object.freeze({
    props: Object.freeze({ ...COMMON_PROPS, tabs: p("object", { required: true, max: MAX_TABS }) }),
    children: "list",
  }),
  Image: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      url: p("string", { required: true, bindable: true, max: 2048 }),
      description: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
      fit: p("enum", { enum: ["contain", "cover", "fill", "none", "scaleDown"] }),
      variant: p("enum", { enum: ["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"] }),
      // The picture's box: square (a tile's own default), wide (16:9) or tall (3:4). Frank, 2026-11-09: the
      // shape is the card's to choose; left out, the variant and its place decide.
      aspect: p("enum", { enum: ["square", "wide", "tall"] }),
    }),
    children: "none",
  }),
  AudioPlayer: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      url: p("string", { required: true, bindable: true, max: 2048 }),
      description: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
    }),
    children: "none",
  }),
  Segmented: Object.freeze({
    props: Object.freeze({
      ...COMMON_PROPS,
      label: fieldLabel,
      options: p("object", { required: true, bindable: true, max: MAX_SEGMENTS }),
      value: p("string", { required: true, bindable: true, max: LIMITS.maxLabelChars }),
      checks,
    }),
    children: "none",
  }),
  // ── Added when a recipe could not be composed (DECISIONS 61) ────────────
  Route: Object.freeze({
    // A journey line: the start and the end at the ends, a hairline between
    // with the duration above it, the stops on and under it, and the vehicle's
    // icon on it. Flights, trains, ferries, deliveries.
    props: Object.freeze({
      ...COMMON_PROPS,
      // `{ label, sublabel? }` of literal strings (a time, a place); a bare
      // string is its label. Bound, the whole end binds, as a list item's
      // `{ "path": "from" }`; the engine resolves a bound prop, not a field.
      from: p("object", { required: true, bindable: true }),
      to: p("object", { required: true, bindable: true }),
      duration: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
      // A count or a short label ("Direct", "1 stop"); `readRouteStops` reads
      // both. A literal count is stored as its digits, the engine's string.
      stops: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
      icon,
    }),
    children: "none",
  }),
  Rating: Object.freeze({
    // Stars: one filled star, the value, an optional word for it and the
    // number of reviews. The value is a number on `scale` (ruling 52: a
    // rating refuses words; they go in `label`).
    props: Object.freeze({
      ...COMMON_PROPS,
      value: p("number", { required: true, bindable: true }),
      count: p("number", { bindable: true }),
      label,
      scale: p("number"),
    }),
    children: "none",
  }),
  // ── Added under DECISIONS 67 (lane cards-canon-4b) ─────────────────────
  Mark: Object.freeze({
    // A 40 px rounded square carrying a short code or initials, in a tone:
    // a carrier, a brand, a person, a site. The demo's airline mark at the
    // left of a flight's route. A logo at `image` is drawn instead of the
    // letters once it has loaded; until then, or when it fails, the letters.
    props: Object.freeze({
      ...COMMON_PROPS,
      code: p("string", { required: true, bindable: true, max: MARK_MAX_CHARS }),
      // Bindable, as Badge.tone: each carrier in a list takes its own colour from the data.
      tone: p("enum", { enum: TONES, bindable: true }),
      // https only and never an SVG, as Image.url; a bound value may be a handle the runtime resolves (media.ts).
      image: p("string", { bindable: true, max: 2048 }),
    }),
    children: "none",
  }),
  // ── Added under DECISIONS 86 (lane cards-table) ────────────────────────
  Table: Object.freeze({
    // Records with a figure per column (standings, scores, timetables by row, statements), never prose: a short
    // heading per column, a row per record. Round 32 of the steering runs drew a league table and a scoreboard as
    // strings because nothing here drew rows of records; spec-table is two to four things with a row per spec.
    props: Object.freeze({
      ...COMMON_PROPS,
      // `[{ label, key, align?, width? }]`, literal: what each column is called and the key its cells sit under in
      // each row. `checkTableColumns` refuses a binding inside one, which the engine would draw as written.
      columns: p("object", { required: true, max: MAX_TABLE_COLUMNS }),
      // A row per record, `{ <key>: cell }`, written or bound to the data; a cell is a short text or a number, or
      // `{ value, tone?, mark? }` (a pill in a tone, a short code before it). `readTable` is the one reading.
      rows: p("object", { required: true, bindable: true, max: LIMITS.maxListItems }),
      // A line under the rows: where the figures come from, when they were true.
      caption: p("string", { bindable: true, max: LIMITS.maxFieldLabelChars }),
    }),
    children: "none",
  }),
  // ── Added under DECISIONS 92 (lane cards-chart) & extended under D-1204 ─
  Chart: Object.freeze({
    // A few values to compare at a glance (bars, grouped bars, 100% stacked bars) or a trend over ordered points
    // (a line, or a compact sparkline inside a stat tile), drawn as plain SVG. A Table when the exact figures matter
    // more than the shape. No pie or donut: a bar does the job more readably.
    props: Object.freeze({
      ...COMMON_PROPS,
      kind: p("enum", { required: true, enum: CHART_KINDS }),
      // `[{ label, value }]` (bar/line), `[{ label, values }]` (groupedBar/stackedBar), or `number[] | [{ label, value }]`
      // (sparkline), written or bound whole; at most CHART_MAX_POINTS of the kind (`checkChartLiterals`, `checkBoundLists`).
      points: p("object", { required: true, bindable: true, max: CHART_MAX_POINTS.line }),
      // A line's second series (lanes/chart.md, "Second series"): `[{ label, value }]` under points' labels in their
      // order, a label it has no value for left out; written or bound whole, at the line's cap. Only a line draws it.
      compare: p("object", { bindable: true, max: CHART_MAX_POINTS.line }),
      // Series names for the legend (2 on line+compare, 2..4 on groupedBar, 2..5 on stackedBar); literal or bound whole.
      series: p("object", { bindable: true, max: CHART_MAX_SERIES.stackedBar }),
      // Accent tone for `sparkline` (default "brand"); refused on multi-series bar kinds where the series palette owns colour.
      tone: p("enum", { enum: TONES, bindable: true }),
      unit: p("string", { bindable: true, max: CHART_UNIT_MAX_CHARS }),
      // The label of the point or category the story is about: drawn in full colour while others dim.
      highlight: p("string", { bindable: true, max: CHART_LABEL_MAX_CHARS }),
      // A line under the chart: where the figures come from, when they were true.
      caption: p("string", { bindable: true, max: LIMITS.maxFieldLabelChars }),
    }),
    children: "none",
  }),
  // ── Added under D-1204 (T-1204, five new visualisations) ───────────────
  OrgChart: Object.freeze({
    // A top-down hierarchy tree (`root: { title, subtitle?, note?, badge?, tone?, children? }`), up to 4 levels and
    // 30 nodes, with elbow connectors on desktop and an indented elbow outline on narrow panes.
    props: Object.freeze({
      ...COMMON_PROPS,
      root: p("object", { required: true, bindable: true }),
      caption: p("string", { bindable: true, max: LIMITS.maxFieldLabelChars }),
    }),
    children: "none",
  }),
  Flow: Object.freeze({
    // A directed flow or pipeline diagram of stages joined by labelled solid or dashed arrows, supporting forks,
    // merges and retry back-edges; left-to-right or top-down on desktop, stacked on narrow panes.
    props: Object.freeze({
      ...COMMON_PROPS,
      nodes: p("object", { required: true, bindable: true, max: FLOW_MAX_NODES }),
      edges: p("object", { required: true, bindable: true, max: FLOW_MAX_EDGES }),
      direction: p("enum", { enum: FLOW_DIRECTIONS }),
      caption: p("string", { bindable: true, max: LIMITS.maxFieldLabelChars }),
    }),
    children: "none",
  }),
  Timeline: Object.freeze({
    // Horizontal duration bars with optional progress fills, row and schedule-wide milestones, and a Today reference
    // line across either UTC ISO dates/datetimes or non-negative numeric offsets with a unit.
    props: Object.freeze({
      ...COMMON_PROPS,
      rows: p("object", { required: true, bindable: true, max: TIMELINE_MAX_ROWS }),
      milestones: p("object", { bindable: true, max: TIMELINE_MAX_MILESTONES }),
      today: p("string", { bindable: true, max: TIMELINE_TODAY_MAX_CHARS }),
      todayLabel: p("string", { bindable: true, max: TIMELINE_TODAY_LABEL_MAX_CHARS }),
      unit: p("string", { bindable: true, max: TIMELINE_UNIT_MAX_CHARS }),
      caption: p("string", { bindable: true, max: LIMITS.maxFieldLabelChars }),
    }),
    children: "none",
  }),
  Meter: Object.freeze({
    // A target or quota progress meter (`role="meter"`), supporting over-quota values (`value > max`) with an
    // automatic threshold tick and optional footer labels; composes inside stat tiles or standalone cards.
    props: Object.freeze({
      ...COMMON_PROPS,
      value: p("number", { required: true, bindable: true }),
      max: p("number", { required: true, bindable: true }),
      target: p("number", { bindable: true }),
      tone: p("enum", { enum: TONES, bindable: true }),
      label: p("string", { bindable: true, max: LIMITS.maxLabelChars }),
      targetLabel: p("string", { bindable: true, max: CHART_LABEL_MAX_CHARS }),
    }),
    children: "none",
  }),
});

/** In a pure thunk, so the UI's bundle, which never reads it, drops it (see LIST_CAP_HINTS). */
export const COMPONENT_NAMES = /* @__PURE__ */ (() => Object.freeze(Object.keys(COMPONENTS)))();

/**
 * How far a Stepper's bar is filled: its `progress` held to the share from 0
 * to 1 that it is, or null when there is no bar to draw. One reading for the
 * view and the channels; a literal out of range is refused before it is
 * stored, a bound one is held to the range here.
 */
export function readStepProgress(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(1, Math.max(0, value));
}

/** A Rating's scale when the card names none: five stars. */
export const RATING_DEFAULT_SCALE = 5;
/** The largest scale a Rating takes: a score out of ten. A percentage is a Text. */
export const RATING_MAX_SCALE = 10;

/**
 * What a Route's `stops` says, read the same way by the card and by a channel:
 * the count of stops, and the label written under the line. A whole number is
 * a count; digits alone are a count with no label; a label that starts with a
 * whole number ("1 stop", "2 escales") is both. Words are never read: a label
 * with no leading number ("Direct") is only a label. Null when there is nothing.
 *
 * @param {unknown} value
 * @returns {{ count?: number, label?: string } | null}
 */
export function readRouteStops(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? { count: value } : null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const label = value.trim();
  if (!label) {
    return null;
  }
  const lead = /^(\d{1,3})(?!\d)/.exec(label);
  if (!lead) {
    return { label };
  }
  const count = Number(lead[1]);
  return lead[1].length === label.length ? { count } : { count, label };
}

/**
 * A Mark's code as the card draws it and a channel reads it (DECISIONS 67): one
 * line, trimmed, cut to MARK_MAX_CHARS characters as a reader counts them
 * (grapheme clusters, so an accented letter or a flag is one and is never cut
 * in half). A bound name ("Lufthansa") comes out as its first three ("Luf"),
 * never spilling out of the square. Empty when there is nothing to draw.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function readMarkCode(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  const line = String(value).replace(/\s+/g, " ").trim();
  if (!line) {
    return "";
  }
  const segmenter =
    typeof Intl === "object" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;
  const characters = segmenter ? Array.from(segmenter.segment(line), (part) => part.segment) : Array.from(line);
  return characters.slice(0, MARK_MAX_CHARS).join("").trim();
}

/**
 * One Table cell as the card draws it and a channel reads it (DECISIONS 86): its text on one line, whether it is a
 * number (drawn in tabular figures, and its column read to the end), the tone of the pill it is drawn as, and the
 * mark before it, read by `readMarkCode`. A cell is a short text, a number, or `{ value, tone?, mark? }`; anything
 * else, an empty text and a missing value are no cell (null), drawn as nothing: a value nobody has is left out.
 *
 * @param {unknown} value
 * @returns {{ text: string, numeric: boolean, tone?: string, mark?: string } | null}
 */
export function readTableCell(value) {
  const record = isPlainObject(value) ? value : null;
  const raw = record ? record.value : value;
  const numeric = typeof raw === "number" && Number.isFinite(raw);
  const text = numeric ? String(raw) : typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  const mark = record ? readMarkCode(record.mark) : "";
  if (!text && !mark) {
    return null;
  }
  const tone = record && TONES.includes(record.tone) ? record.tone : undefined;
  return { text, numeric, ...(tone ? { tone } : {}), ...(mark ? { mark } : {}) };
}

/**
 * A Table as the card draws it and a channel reads it: its columns (the heading on one line, the key, where the
 * cells sit, whether the column takes the room left), each row's cells in column order through `readTableCell`, and
 * `lead`, the last of the columns that name a row: the first column holding text, with any columns of figures before
 * it (a league's position and its team: "1 Arsenal"), or the first column when every column is figures. On a phone a
 * row that does not fit becomes a block headed by those columns, and a channel's line for the row starts with them.
 * A column with no `align` whose cells are all numbers reads to the end. A row that is not a record is skipped (the
 * gate refuses one; this reading draws what it can of a card stored before it).
 *
 * @param {unknown} columns
 * @param {unknown} rows
 */
export function readTable(columns, rows) {
  const cols = (Array.isArray(columns) ? columns : []).filter(
    (column) => isPlainObject(column) && typeof column.key === "string" && typeof column.label === "string",
  );
  const cells = (Array.isArray(rows) ? rows : [])
    .filter(isPlainObject)
    .map((row) =>
      cols.map((column) =>
        readTableCell(Object.prototype.hasOwnProperty.call(row, column.key) ? row[column.key] : undefined),
      ),
    );
  const filled = (index) => cells.some((row) => row[index] !== null);
  const figures = cols.map(
    (_column, index) => filled(index) && cells.every((row) => row[index] === null || row[index].numeric),
  );
  const named = figures.findIndex((figure, index) => !figure && filled(index));
  return {
    columns: cols.map((column, index) => ({
      label: column.label.replace(/\s+/g, " ").trim(),
      key: column.key,
      align: TABLE_ALIGNS.includes(column.align) ? column.align : figures[index] ? "end" : "start",
      fill: column.width === "fill",
    })),
    rows: cells,
    lead: Math.max(0, named),
  };
}

/**
 * What a person says of a card on a deck that turns over (DECISIONS 88): the words of the two buttons under its back,
 * as the deck's answer carries them, `{ <card value>: "knew" | "not-yet" }`. A card with no mark was not reached.
 */
export const DECK_MARKS = Object.freeze(["knew", "not-yet"]);

/**
 * A deck's marks as the answer carries them, or null: a record of at least one card's value to a mark in
 * `DECK_MARKS`, with no key that reaches the prototype. One reading for the deck, the answer's line in the chat and
 * the door.
 *
 * @param {unknown} value
 * @returns {Record<string, "knew" | "not-yet"> | null}
 */
export function readDeckMarks(value) {
  if (!isPlainObject(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    return null;
  }
  const marks = {};
  for (const key of keys) {
    if (PROTOTYPE_KEYS.has(key) || !DECK_MARKS.includes(value[key])) {
      return null;
    }
    marks[key] = value[key];
  }
  return marks;
}

/**
 * A question's reveal against the person's pick (DECISIONS 88), as the card draws it and a channel reads it: the right
 * answer as a list, the note, what was picked (a string from the web, a list from a channel) and the verdict: `none`
 * with nothing picked, `right` when the picks are the answers as a set, else `wrong`. Null when the reveal does not
 * read (no answer, an empty one, a binding the caller has not resolved).
 *
 * @param {unknown} reveal
 * @param {unknown} value
 * @returns {{ answer: string[], note?: string, picked: string[], verdict: "right" | "wrong" | "none" } | null}
 */
export function readChoiceReveal(reveal, value) {
  if (!isPlainObject(reveal)) {
    return null;
  }
  const raw = reveal.answer;
  const answer = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  if (!answer || answer.length === 0 || !answer.every((item) => typeof item === "string" && item !== "")) {
    return null;
  }
  const picked =
    typeof value === "string"
      ? value
        ? [value]
        : []
      : Array.isArray(value)
        ? value.filter((item) => typeof item === "string" && item !== "")
        : [];
  const right = new Set(answer);
  const chosen = new Set(picked);
  const same = chosen.size === right.size && [...chosen].every((item) => right.has(item));
  const note = typeof reveal.note === "string" && reveal.note.trim() ? reveal.note : undefined;
  return {
    answer: [...answer],
    ...(note ? { note } : {}),
    picked,
    verdict: picked.length === 0 ? "none" : same ? "right" : "wrong",
  };
}

/**
 * Whether a card holds a question whose answer has been shown (DECISIONS 88): a ChoiceCards with an action, a reveal
 * that reads (written, or bound to an absolute path) and a pick at its absolute `value` path. Such a question is
 * settled: the person cannot change the pick once the answer is in view; asking it again is a new card.
 *
 * @param {unknown} card
 * @param {unknown} data
 * @returns {boolean}
 */
export function choiceRevealed(card, data) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const model = isPlainObject(data) ? data : {};
  const absolute = (value) => isBinding(value) && value.path.startsWith("/");
  return components.some((component) => {
    if (
      !isPlainObject(component) ||
      component.component !== "ChoiceCards" ||
      component.action === undefined ||
      !absolute(component.value)
    ) {
      return false;
    }
    const reveal = isBinding(component.reveal)
      ? absolute(component.reveal)
        ? resolvePath(component.reveal.path, model, "")
        : undefined
      : component.reveal;
    const read = readChoiceReveal(reveal, resolvePath(component.value.path, model, ""));
    return read !== null && read.verdict !== "none";
  });
}

/** One line of a chart's text: whitespace folded, a finite number written as its digits; empty for anything else. */
function chartText(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** Largest-remainder integer percentages summing to 100 for a 100% stacked bar row. */
function largestRemainderShares(values, total) {
  if (total <= 0 || values.length === 0) {
    return values.map(() => 0);
  }
  const exact = values.map((value) => (value / total) * 100);
  const floors = exact.map((share) => Math.floor(share));
  let remainder = 100 - floors.reduce((sum, share) => sum + share, 0);
  const order = exact
    .map((share, i) => ({ i, frac: share - floors[i], value: values[i] }))
    .toSorted((a, b) => b.frac - a.frac || b.value - a.value || a.i - b.i);
  for (let k = 0; k < remainder && k < order.length; k += 1) {
    floors[order[k].i] += 1;
  }
  return floors;
}

/**
 * A Chart as the card draws it and a channel reads it (DECISIONS 92; D-1204), from its props with any binding
 * resolved. Existing `bar` and `line` charts return `{ kind, points, mark, names }` unchanged; `groupedBar` and
 * `stackedBar` add `groups` (with 100%-summing `shares` on `stackedBar`) and `series`; `sparkline` reads either
 * plain numbers or `{ label, value }` points and carries `tone` (default "brand").
 *
 * @param {{ kind?: unknown, points?: unknown, highlight?: unknown, compare?: unknown, series?: unknown, tone?: unknown }} chart
 */
export function readChart(chart) {
  const kind = chart?.kind;
  const marked = chartText(chart?.highlight);

  if (kind === "groupedBar" || kind === "stackedBar") {
    const rawSeries = Array.isArray(chart?.series) ? chart.series.map(chartText).filter(Boolean) : [];
    const series = rawSeries.length >= 2 ? rawSeries : [];
    const groups = [];
    if (series.length >= 2) {
      for (const point of Array.isArray(chart?.points) ? chart.points : []) {
        if (!isPlainObject(point) || !Array.isArray(point.values)) {
          continue;
        }
        const label = chartText(point.label);
        if (!label) {
          continue;
        }
        if (kind === "stackedBar") {
          const values = series.map((_, i) => {
            const v = point.values[i];
            return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
          });
          const total = values.reduce((sum, v) => sum + v, 0);
          if (total <= 0) {
            continue;
          }
          groups.push({ label, values, total, shares: largestRemainderShares(values, total) });
        } else {
          const values = series.map((_, i) => {
            const v = point.values[i];
            return typeof v === "number" && Number.isFinite(v) ? v : null;
          });
          if (!values.some((v) => v !== null)) {
            continue;
          }
          const total = values.reduce((sum, v) => sum + (v ?? 0), 0);
          groups.push({ label, values, total });
        }
      }
    }
    return {
      kind,
      points: [],
      mark: marked ? groups.findIndex((group) => group.label === marked) : -1,
      names: null,
      groups,
      series,
    };
  }

  if (kind === "sparkline") {
    const points = [];
    for (const point of Array.isArray(chart?.points) ? chart.points : []) {
      if (typeof point === "number" && Number.isFinite(point)) {
        points.push({ label: "", value: point });
      } else if (isPlainObject(point) && typeof point.value === "number" && Number.isFinite(point.value)) {
        points.push({ label: chartText(point.label), value: point.value });
      }
    }
    const tone = TONES.includes(chart?.tone) ? chart.tone : "brand";
    return { kind: "sparkline", points, mark: -1, names: null, tone };
  }

  const read = (list) => {
    const out = [];
    for (const point of Array.isArray(list) ? list : []) {
      const label = isPlainObject(point) ? chartText(point.label) : "";
      if (label && typeof point.value === "number" && Number.isFinite(point.value)) {
        out.push({ label, value: point.value });
      }
    }
    return out;
  };
  const points = read(chart?.points);
  const line = kind === "line";
  const names = line && Array.isArray(chart.series) ? chart.series.map(chartText).filter(Boolean) : [];
  let at = -1;
  for (const second of names.length === 2 ? read(chart.compare) : []) {
    const index = points.findIndex((point, i) => i > at && point.label === second.label);
    if (index >= 0) {
      points[index].compare = second.value;
      at = index;
    }
  }
  return {
    kind: line ? "line" : "bar",
    points,
    mark: marked ? points.findIndex((point) => point.label === marked) : -1,
    names: at < 0 ? null : [names[0], names[1]],
  };
}

/**
 * A Chart's value as the card writes it on a bar and a channel in its list: the figures in `locale` (the reader's on
 * the card; a channel has none and passes its own), at most two decimals, and the unit: a currency sign before them,
 * pence and cents written out ("£1,204", "-£42.10"), "%" straight after ("62%"), any other unit after a space
 * ("12.5 kg", "40 votes").
 *
 * @param {number} value
 * @param {unknown} unit
 * @param {string} [locale]
 */
export function chartValueText(value, unit, locale) {
  const text = chartText(unit);
  const money = /^\p{Sc}+$/u.test(text);
  const figures = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 2,
    minimumFractionDigits: money && !Number.isInteger(value) ? 2 : 0,
  }).format(Math.abs(value));
  const sign = value < 0 ? "-" : "";
  return money ? `${sign}${text}${figures}` : `${sign}${figures}${text === "%" ? "%" : text ? ` ${text}` : ""}`;
}

/**
 * One point of a Chart in words, as a screen reader hears it under the card and a channel lists it: its label, then its
 * value with the unit (`chartValueText`), and on a line with a second series each value after its line's name, the
 * second only where it has one ("Mar: This year £1,105, Last year £1,160"; "Feb: This year £1,240").
 *
 * @param {{ label: string, value: number, compare?: number }} point
 * @param {[string, string] | null} names
 * @param {unknown} unit
 * @param {string} [locale]
 */
export function chartPointText(point, names, unit, locale) {
  const value = (figure) => chartValueText(figure, unit, locale);
  if (!names) {
    return `${point.label}: ${value(point.value)}`;
  }
  return `${point.label}: ${names[0]} ${value(point.value)}${point.compare === undefined ? "" : `, ${names[1]} ${value(point.compare)}`}`;
}

/** One line of clean card text: whitespace folded and trimmed, empty for non-strings. */
function cleanLine(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/**
 * An OrgChart's recursive `root` as the card draws it and a channel reads it (T-1204 / D-1204): normalises
 * whitespace on `title`, `subtitle`, `note`, `badge`, validates `tone` against `TONES`, drops empty optional strings,
 * and walks recursively up to `ORG_CHART_MAX_DEPTH` with cycle and node-count guards. Returns null when `root` has no
 * valid `title`.
 *
 * @param {unknown} root
 */
export function readOrgChart(root) {
  const seen = new WeakSet();
  let count = 0;
  const readNode = (node, depth) => {
    if (!isPlainObject(node) || depth > ORG_CHART_MAX_DEPTH || count >= ORG_CHART_MAX_NODES || seen.has(node)) {
      return null;
    }
    const title = cleanLine(node.title);
    if (!title) {
      return null;
    }
    seen.add(node);
    count += 1;
    const out = { title };
    const subtitle = cleanLine(node.subtitle);
    if (subtitle) {
      out.subtitle = subtitle;
    }
    const note = cleanLine(node.note);
    if (note) {
      out.note = note;
    }
    const badge = cleanLine(node.badge);
    if (badge) {
      out.badge = badge;
    }
    if (TONES.includes(node.tone)) {
      out.tone = node.tone;
    }
    if (depth < ORG_CHART_MAX_DEPTH && Array.isArray(node.children)) {
      const children = [];
      for (const child of node.children) {
        if (children.length >= ORG_CHART_MAX_CHILDREN || count >= ORG_CHART_MAX_NODES) {
          break;
        }
        const read = readNode(child, depth + 1);
        if (read) {
          children.push(read);
        }
      }
      if (children.length > 0) {
        out.children = children;
      }
    }
    return out;
  };
  return readNode(root, 1);
}

/**
 * A Flow diagram as the card draws it and a channel reads it (T-1204 / D-1204): filters valid nodes and edges,
 * derives `resolvedTone` from explicit `tone` or `status`, classifies cycle-closing edges as `backEdge: true` via DFS
 * from source nodes (falling back to declaration order), and computes forward longest-path `layers` and topological
 * `order`. Never throws on malformed data.
 *
 * @param {{ nodes?: unknown, edges?: unknown, direction?: unknown } | null | undefined} flow
 */
export function readFlow(flow) {
  const direction = flow?.direction === "tb" ? "tb" : "lr";
  const nodes = [];
  const byId = new Map();
  for (const raw of Array.isArray(flow?.nodes) ? flow.nodes : []) {
    if (!isPlainObject(raw) || typeof raw.id !== "string" || !FLOW_NODE_ID_PATTERN.test(raw.id)) {
      continue;
    }
    if (PROTOTYPE_KEYS.has(raw.id) || byId.has(raw.id)) {
      continue;
    }
    const label = cleanLine(raw.label);
    if (!label) {
      continue;
    }
    const sublabel = cleanLine(raw.sublabel);
    const tone = TONES.includes(raw.tone) ? raw.tone : undefined;
    const status = FLOW_NODE_STATUSES.includes(raw.status) ? raw.status : undefined;
    const icon = typeof raw.icon === "string" && ICONS.includes(raw.icon) ? raw.icon : undefined;
    const resolvedTone =
      tone ??
      (status === "done" ? "success" : status === "active" ? "info" : status === "error" ? "danger" : "neutral");
    const node = {
      id: raw.id,
      label,
      ...(sublabel ? { sublabel } : {}),
      ...(tone ? { tone } : {}),
      resolvedTone,
      ...(status ? { status } : {}),
      ...(icon ? { icon } : {}),
    };
    nodes.push(node);
    byId.set(raw.id, node);
  }

  const edges = [];
  const edgeKeys = new Set();
  for (const raw of Array.isArray(flow?.edges) ? flow.edges : []) {
    if (!isPlainObject(raw) || typeof raw.from !== "string" || typeof raw.to !== "string") {
      continue;
    }
    if (raw.from === raw.to || !byId.has(raw.from) || !byId.has(raw.to)) {
      continue;
    }
    const label = cleanLine(raw.label);
    const key = `${raw.from}\u0000${raw.to}\u0000${label}`;
    if (edgeKeys.has(key)) {
      continue;
    }
    edgeKeys.add(key);
    edges.push({
      from: raw.from,
      to: raw.to,
      ...(label ? { label } : {}),
      tone: TONES.includes(raw.tone) ? raw.tone : "neutral",
      style: FLOW_EDGE_STYLES.includes(raw.style) ? raw.style : "solid",
      backEdge: false,
    });
  }

  // Classify cycle-closing back-edges via DFS starting from in-degree 0 sources, then declaration order.
  const inDegree = new Map(nodes.map((node) => [node.id, 0]));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  for (const [index, edge] of edges.entries()) {
    outgoing.get(edge.from).push(index);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }
  const color = new Map(); // 0/undefined = unvisited, 1 = active stack, 2 = done
  const dfs = (id) => {
    color.set(id, 1);
    for (const edgeIndex of outgoing.get(id) ?? []) {
      const edge = edges[edgeIndex];
      const nextColor = color.get(edge.to) ?? 0;
      if (nextColor === 1) {
        edge.backEdge = true;
      } else if (nextColor === 0) {
        dfs(edge.to);
      }
    }
    color.set(id, 2);
  };
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0 && !color.has(node.id)) {
      dfs(node.id);
    }
  }
  for (const node of nodes) {
    if (!color.has(node.id)) {
      dfs(node.id);
    }
  }

  // Longest-path layer assignment and deterministic topological order on forward edges only.
  const fwdIn = new Map(nodes.map((node) => [node.id, 0]));
  const fwdOut = new Map(nodes.map((node) => [node.id, []]));
  const indexById = new Map(nodes.map((node, i) => [node.id, i]));
  for (const edge of edges) {
    if (edge.backEdge) {
      continue;
    }
    fwdOut.get(edge.from).push(edge.to);
    fwdIn.set(edge.to, (fwdIn.get(edge.to) ?? 0) + 1);
  }
  const layers = {};
  for (const node of nodes) {
    layers[node.id] = 0;
  }
  const ready = nodes.filter((node) => (fwdIn.get(node.id) ?? 0) === 0).map((node) => node.id);
  const order = [];
  while (ready.length > 0) {
    ready.sort((a, b) => layers[a] - layers[b] || indexById.get(a) - indexById.get(b));
    const id = ready.shift();
    order.push(id);
    for (const to of fwdOut.get(id) ?? []) {
      if (layers[id] + 1 > layers[to]) {
        layers[to] = layers[id] + 1;
      }
      const left = (fwdIn.get(to) ?? 1) - 1;
      fwdIn.set(to, left);
      if (left === 0) {
        ready.push(to);
      }
    }
  }
  for (const node of nodes) {
    if (!order.includes(node.id)) {
      order.push(node.id);
    }
  }
  return { direction, nodes, edges, order, layers };
}

const MS_PER_DAY = 86_400_000;

/**
 * Pure UTC ISO 8601 date (`YYYY-MM-DD`) or datetime (`YYYY-MM-DDTHH:MM[:SS][Z]`) parser with strict calendar
 * round-trip validation so impossible dates like `2026-02-30` return null and local timezone never shifts a day.
 */
function parseIsoUtc(text) {
  if (typeof text !== "string") {
    return null;
  }
  const trimmed = text.trim();
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return null;
    }
    return { ms, hasTime: false };
  }
  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z?$/.exec(trimmed);
  if (dtMatch) {
    const year = Number(dtMatch[1]);
    const month = Number(dtMatch[2]);
    const day = Number(dtMatch[3]);
    const hour = Number(dtMatch[4]);
    const minute = Number(dtMatch[5]);
    const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const ms = Date.UTC(year, month - 1, day, hour, minute, second);
    const check = new Date(ms);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return null;
    }
    return { ms, hasTime: true };
  }
  return null;
}

/** Parse one Timeline coordinate as either a UTC ISO date/datetime or a finite number >= 0. */
function parseTimelineCoord(value, allowNumericString = false) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? { mode: "numeric", value, hasTime: false } : null;
  }
  if (typeof value === "string") {
    const iso = parseIsoUtc(value);
    if (iso) {
      return { mode: "date", value: iso.ms, hasTime: iso.hasTime };
    }
    if (allowNumericString) {
      const trimmed = value.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num) && num >= 0) {
          return { mode: "numeric", value: num, hasTime: false };
        }
      }
    }
  }
  return null;
}

/**
 * A Timeline as the card draws it and a channel reads it (T-1204 / D-1204): parses UTC ISO dates/datetimes or
 * non-negative numeric offsets with zero external dependencies, applies inclusive calendar-day span to date-only bars,
 * skips malformed rows safely, and computes the plotted axis `[min, max]` and `todayPosition`.
 *
 * @param {{ rows?: unknown, milestones?: unknown, today?: unknown, todayLabel?: unknown, unit?: unknown } | null | undefined} timeline
 */
export function readTimeline(timeline) {
  const unit = cleanLine(timeline?.unit);
  const todayLabel = cleanLine(timeline?.todayLabel);
  const rawRows = Array.isArray(timeline?.rows) ? timeline.rows : [];
  const rawMilestones = Array.isArray(timeline?.milestones) ? timeline.milestones : [];

  let mode = null;
  for (const row of rawRows) {
    if (!isPlainObject(row)) {
      continue;
    }
    const parsed = parseTimelineCoord(row.start, false);
    if (parsed) {
      mode = parsed.mode;
      break;
    }
  }
  if (mode === null) {
    for (const ms of rawMilestones) {
      if (!isPlainObject(ms)) {
        continue;
      }
      const parsed = parseTimelineCoord(ms.at, false);
      if (parsed) {
        mode = parsed.mode;
        break;
      }
    }
  }
  const parsedToday = parseTimelineCoord(timeline?.today, true);
  if (mode === null && parsedToday) {
    mode = parsedToday.mode;
  }
  const resolvedMode = mode ?? "date";

  let hasTime = false;
  const rows = [];
  for (const raw of rawRows) {
    if (!isPlainObject(raw)) {
      continue;
    }
    const label = cleanLine(raw.label);
    if (!label) {
      continue;
    }
    const startParsed = parseTimelineCoord(raw.start, false);
    if (!startParsed || startParsed.mode !== resolvedMode) {
      continue;
    }
    const milestone = raw.milestone === true;
    const endParsed = raw.end === undefined ? null : parseTimelineCoord(raw.end, false);
    if (!milestone && (!endParsed || endParsed.mode !== resolvedMode || endParsed.value < startParsed.value)) {
      continue;
    }
    if (milestone && endParsed && (endParsed.mode !== resolvedMode || endParsed.value !== startParsed.value)) {
      continue;
    }
    const rowHasTime = startParsed.hasTime || Boolean(endParsed?.hasTime);
    if (rowHasTime) {
      hasTime = true;
    }
    const rawStart = startParsed.value;
    const rawEnd = milestone ? rawStart : endParsed.value;
    const start = rawStart;
    const end = !milestone && resolvedMode === "date" && !rowHasTime ? rawEnd + MS_PER_DAY : rawEnd;
    const sublabel = cleanLine(raw.sublabel);
    const group = cleanLine(raw.group);
    const progress =
      typeof raw.progress === "number" && Number.isFinite(raw.progress)
        ? Math.min(1, Math.max(0, raw.progress))
        : undefined;
    const tone = TONES.includes(raw.tone) ? raw.tone : milestone ? "info" : "brand";
    rows.push({
      label,
      ...(sublabel ? { sublabel } : {}),
      ...(group ? { group } : {}),
      start,
      end,
      rawStart,
      rawEnd,
      hasTime: rowHasTime,
      ...(progress !== undefined ? { progress } : {}),
      tone,
      milestone,
    });
  }

  const milestones = [];
  for (const raw of rawMilestones) {
    if (!isPlainObject(raw)) {
      continue;
    }
    const label = cleanLine(raw.label);
    const atParsed = parseTimelineCoord(raw.at, false);
    if (!label || !atParsed || atParsed.mode !== resolvedMode) {
      continue;
    }
    if (atParsed.hasTime) {
      hasTime = true;
    }
    milestones.push({
      label,
      at: atParsed.value,
      hasTime: atParsed.hasTime,
      tone: TONES.includes(raw.tone) ? raw.tone : "brand",
    });
  }

  const today = parsedToday && parsedToday.mode === resolvedMode ? parsedToday.value : null;
  if (parsedToday && parsedToday.mode === resolvedMode && parsedToday.hasTime) {
    hasTime = true;
  }

  const coords = [];
  for (const row of rows) {
    coords.push(row.start, row.end);
  }
  for (const ms of milestones) {
    coords.push(ms.at);
  }
  if (coords.length === 0) {
    const anchor = today ?? 0;
    return {
      mode: resolvedMode,
      hasTime,
      rows,
      milestones,
      today,
      todayLabel,
      unit,
      min: anchor,
      max: anchor,
      todayPosition: today === null ? null : "in",
    };
  }
  let min = Math.min(...coords);
  let max = Math.max(...coords);
  const padUnit = resolvedMode === "date" ? MS_PER_DAY : 1;
  let todayPosition = null;
  if (today !== null) {
    const span = Math.max(max - min, padUnit);
    if (today >= min - span * 0.15 && today <= max + span * 0.15) {
      min = Math.min(min, today);
      max = Math.max(max, today);
      todayPosition = "in";
    } else {
      todayPosition = today < min ? "before" : "after";
    }
  }
  if (max <= min) {
    min -= padUnit;
    max += padUnit;
  }
  return { mode: resolvedMode, hasTime, rows, milestones, today, todayLabel, unit, min, max, todayPosition };
}

/**
 * A target/quota Meter as the card draws it and a channel reads it (T-1204 / D-1204): computes `percent`, `scaleMax`,
 * `fillRatio`, `tickRatio` (using explicit `target`, or automatic quota mark at `max` when `value > max`), and
 * `exceeded`. Returns null when `value` or `max` is missing or invalid so optional tile meters collapse cleanly.
 *
 * @param {{ value?: unknown, max?: unknown, target?: unknown, tone?: unknown, label?: unknown, targetLabel?: unknown } | null | undefined} meter
 */
export function readMeter(meter) {
  if (!meter || typeof meter !== "object") {
    return null;
  }
  const { value, max } = meter;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) {
    return null;
  }
  const target =
    typeof meter.target === "number" && Number.isFinite(meter.target) && meter.target > 0 ? meter.target : null;
  const percent = Math.round((value / max) * 100);
  const scaleMax = Math.max(max, value, target ?? 0);
  const fillRatio = value / scaleMax;
  const tickRatio = target !== null ? target / scaleMax : value > max ? max / scaleMax : null;
  const exceeded = value > max;
  const tone = TONES.includes(meter.tone) ? meter.tone : "brand";
  const label = cleanLine(meter.label);
  const targetLabel = cleanLine(meter.targetLabel);
  return { value, max, target, percent, scaleMax, fillRatio, tickRatio, exceeded, tone, label, targetLabel };
}

/** The components whose bound value is the operator's choice; a channel projection turns them into buttons. */
export const CHOICE_COMPONENT_NAMES = Object.freeze(["ChoiceCards", "ChoicePicker"]);

/** What a person presses, which says nothing of the thing it is drawn in; and the layouts that only arrange it. */
const CONTROL_COMPONENTS = new Set(["Link", "Button"]);
const ARRANGING_COMPONENTS = new Set(["Row", "Column", "List", "Grid", "Card"]);

/**
 * Whether a ChoiceCards' `children` (its row template, or a list of ids) draw nothing but links and buttons, alone or
 * inside layouts. Such a child names no option, so the choice keeps the option's own title, words and picture and
 * draws the child under them, not in their place (six style cards once read "See this style" and nothing else).
 * `get` reads one of the card's components by its id.
 */
export function childrenOnlyControls(children, get, depth = 0) {
  const ids = Array.isArray(children) ? children : [children?.componentId];
  return (
    ids.length > 0 &&
    ids.every((id) => {
      const component = typeof id === "string" && depth < LIMITS.maxDepth ? get(id) : undefined;
      if (!component) {
        return false;
      }
      if (CONTROL_COMPONENTS.has(component.component)) {
        return true;
      }
      return (
        ARRANGING_COMPONENTS.has(component.component) &&
        childrenOnlyControls(component.children ?? [component.child], get, depth + 1)
      );
    })
  );
}

/** The components a person fills in; a card with a submit that holds one is a form the chat frames. */
export const INPUT_COMPONENT_NAMES = Object.freeze([
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
  "SortableList",
  "KeyValueField",
  "VaultField",
  "ConfirmField",
]);

/**
 * The components that make a card a set of things to read or pick from; the chat draws them bare in the reply. A
 * Table's rows are such a set (DECISIONS 86), and a pick under one is the pick under a display, as the compare's is.
 */
export const COLLECTION_COMPONENT_NAMES = Object.freeze(["List", "Grid", "CardStack", "Tabs", "ChoiceCards", "Table"]);

// ── Small helpers ──────────────────────────────────────────────────────────

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function isBinding(value) {
  return isPlainObject(value) && Object.keys(value).length === 1 && typeof value.path === "string";
}

function isCall(value) {
  return isPlainObject(value) && typeof value.call === "string";
}

/** RFC 6901 pointer from segments. */
function pointer(...segments) {
  return segments.map((s) => "/" + String(s).replace(/~/g, "~0").replace(/\//g, "~1")).join("");
}

/** Control characters other than tab, newline and carriage return. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function hasControlChars(text) {
  return CONTROL_CHARS.test(text);
}

function fold(name) {
  return String(name)
    .toLowerCase()
    .replace(/[-_\s]/g, "");
}

/** Bounded Levenshtein distance, bailing out above `limit`. */
function distance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) {
    return limit + 1;
  }
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      rowMin = Math.min(rowMin, current[j]);
    }
    if (rowMin > limit) {
      return limit + 1;
    }
    previous = current;
  }
  return previous[b.length];
}

/** The closest name in `candidates` to `name`, or null when nothing is close. */
function nearest(name, candidates) {
  const target = fold(name);
  if (!target) {
    return null;
  }
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const folded = fold(candidate);
    if (folded === target) {
      return candidate;
    }
    const limit = Math.max(2, Math.floor(target.length / 3));
    const d = distance(target, folded, limit);
    if (d < bestDistance && d <= limit) {
      bestDistance = d;
      best = candidate;
    }
  }
  return best;
}

/**
 * The basic catalogue's icon names, for a model that copied them: each maps to
 * the lucide name Player One draws. Used for hints only, never accepted silently.
 */
const ICON_HINTS = Object.freeze({
  arrowBack: "arrow-left",
  arrowForward: "arrow-right",
  close: "x",
  add: "plus",
  delete: "trash-2",
  edit: "pencil",
  error: "circle-alert",
  warning: "triangle-alert",
  favorite: "heart",
  favoriteOff: "heart",
  locationOn: "map-pin",
  person: "user",
  accountCircle: "user",
  event: "calendar",
  calendarToday: "calendar",
  shoppingCart: "shopping-cart",
  refresh: "refresh-cw",
  share: "share-2",
  notifications: "bell",
  help: "info",
  photo: "image",
  attachFile: "file-text",
  call: "phone",
});

function iconHint(name) {
  if (typeof name !== "string") {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(ICON_HINTS, name)) {
    return ICON_HINTS[name];
  }
  const closest = nearest(name, [...ICONS, ...Object.keys(ICON_HINTS)]);
  if (closest === null) {
    return null;
  }
  return Object.prototype.hasOwnProperty.call(ICON_HINTS, closest) ? ICON_HINTS[closest] : closest;
}

function isReservedActionName(name) {
  return name === "ui_response" || name === DISMISS_ACTION || name === REOPEN_ACTION || name.startsWith("__");
}

/** Does `value` parse as a URL whose protocol is one of `protocols`? Whitespace and case tricks are refused by the parser itself. */
function hasAllowedProtocol(value, protocols) {
  if (typeof value !== "string" || value.length === 0 || hasControlChars(value)) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // A bare scheme (`mailto:`) parses; it opens nothing and is refused.
  if (!protocols.includes(url.protocol) || url.href.length <= url.protocol.length) {
    return false;
  }
  // Require `scheme://` (forward slashes only) for hierarchical web schemes:
  // WHATWG URL accepts `https:host`, `https:/path`, and `https:\\host`, while
  // browsers on an `https:` page resolve `https:path` as a same-origin relative URL.
  if (url.protocol === "https:" || url.protocol === "http:") {
    if (!value.trim().toLowerCase().startsWith(`${url.protocol}//`)) {
      return false;
    }
  }
  return true;
}

/** A call's address: a phone number, an optional leading plus, then digits with spaces, dots, dashes or brackets. */
const TEL_HREF = /^tel:\+?[(0-9][0-9 ().-]{2,24}$/i;

/** Any C0 control or DEL, refused inside decoded workspace segments so `%0a`/`%00` cannot smuggle controls. */
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_CHAR = /[\u0000-\u001F\u007F]/;

/**
 * A file or folder in a Workspace (`workspace://<id>` or `workspace://<id>/<path>`, optional `?query`). The id and
 * every path segment must decode cleanly, hold no `/`, `\` or control character, and never be `.` or `..`; raw
 * whitespace, backslashes, fragments and empty middle segments (`//`) are refused.
 */
export function isWorkspaceHref(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || hasControlChars(value)) {
    return false;
  }
  const match = /^workspace:\/\/([^/?#\s\\]+)(\/[^?#\s\\]*)?(?:\?[^#\s\\]*)?$/i.exec(value);
  if (!match) {
    return false;
  }
  let id;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return false;
  }
  if (!id || id.trim() !== id || id === "." || id === ".." || /[\\/]/.test(id) || ANY_CONTROL_CHAR.test(id)) {
    return false;
  }
  const rawPath = match[2];
  if (rawPath === undefined || rawPath === "/") {
    return true;
  }
  const body = rawPath.endsWith("/") ? rawPath.slice(1, -1) : rawPath.slice(1);
  if (!body) {
    return false;
  }
  for (const rawSeg of body.split("/")) {
    if (!rawSeg) {
      return false;
    }
    let seg;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return false;
    }
    if (!seg || seg === "." || seg === ".." || /[\\/]/.test(seg) || ANY_CONTROL_CHAR.test(seg)) {
      return false;
    }
  }
  return true;
}

/**
 * True when a literal `href` may be opened: `https:`, `mailto:`, `tel:`
 * (LINK_PROTOCOLS), a page inside Player One (`/...`), or a Workspace file
 * (`workspace://...`); a `tel:` only to a phone number, so the dialler is never
 * handed words.
 */
export function isAllowedLinkHref(value) {
  if (isAppPath(value) || isWorkspaceHref(value)) {
    return true;
  }
  if (!hasAllowedProtocol(value, LINK_PROTOCOLS)) {
    return false;
  }
  const href = value.trim();
  return !/^tel:/i.test(href) || (TEL_HREF.test(href) && (href.match(/[0-9]/g) ?? []).length >= 3);
}

/**
 * A page inside Player One (`/chat/…`, `/jobs/…`, `/projects/…`): one leading slash,
 * no scheme, no control characters, opened in the same tab. A card about
 * Player One's own things links to them (the research chats, 2026-10-10). No
 * backslash anywhere: a browser reads `/\evil.example` as `//evil.example`,
 * another site opened in Player One's own tab; and no `//` in the path, which
 * `/..//evil.example` resolves to (lane cards-clickable, 2026-10-10).
 */
export function isAppPath(value) {
  return (
    typeof value === "string" &&
    /^(?![^?#]*\/\/)\/[^\s\\]{0,2047}$/.test(value) &&
    !hasControlChars(value) &&
    !/^\/[^/]*:/.test(value)
  );
}

/** True when a literal picture or sound URL may be loaded: `https:` only, and never an SVG. */
export function isAllowedMediaUrl(value) {
  if (!hasAllowedProtocol(value, MEDIA_PROTOCOLS)) {
    return false;
  }
  const pathname = new URL(value).pathname.toLowerCase();
  return !pathname.endsWith(".svg") && !pathname.endsWith(".svgz");
}

// ── The validator ──────────────────────────────────────────────────────────

/**
 * Per-run state. `errors` grows without bound during the run and is cut to
 * MAX_ERRORS at the end, so the order of the passes is the order of the
 * errors a model sees: shape first, then names, then props, then the graph.
 */
function makeContext() {
  return {
    errors: [],
    fail(path, message, hint) {
      if (this.errors.length < MAX_ERRORS * 4) {
        this.errors.push(hint ? { path, message, hint } : { path, message });
      }
    },
  };
}

/**
 * Turn one input component into `{ at, propAt, id, name, raw }`: the flat
 * v0.9.1 spelling only. The v0.8 nesting under the type name is refused with
 * the flat form spelled out, like the rest of the v0.8 leakage. Returns null
 * after recording the error when the entry is not a component at all.
 */
function readComponent(entry, index, ctx) {
  const at = pointer("components", index);
  if (!isPlainObject(entry)) {
    ctx.fail(at, "a component must be an object", '{ "id": "root", "component": "Column", "children": [] }');
    return null;
  }
  const name = entry.component;
  if (isPlainObject(name)) {
    const keys = Object.keys(name);
    const guess = keys.length === 1 && COMPONENT_NAMES.includes(keys[0]) ? keys[0] : "Text";
    const id = typeof entry.id === "string" && ID_PATTERN.test(entry.id) ? entry.id : "x";
    ctx.fail(
      at + pointer("component"),
      "component nested under its name is the A2UI v0.8 form; cards are v0.9.1",
      `write the props beside the id: { "id": "${id}", "component": "${guess}", ... }`,
    );
    return null;
  }
  if (typeof name !== "string") {
    ctx.fail(
      at + pointer("component"),
      "component must be a string naming a catalogue component",
      `one of ${COMPONENT_NAMES.join(", ")}`,
    );
    return null;
  }
  return { at, propAt: (prop) => at + pointer(prop), id: entry.id, name, raw: entry };
}

/** A string literal, bounded and free of control characters. */
function checkString(value, at, max, ctx) {
  if (typeof value !== "string") {
    ctx.fail(at, "expected a string");
    return false;
  }
  if (value.length > max) {
    ctx.fail(at, `at most ${max} characters (got ${value.length})`);
    return false;
  }
  if (hasControlChars(value)) {
    ctx.fail(at, "control characters are not allowed");
    return false;
  }
  return true;
}

/** A data-model path: a JSON pointer, bounded, and never into the vault unless the caller is a VaultField. */
function checkPath(path, at, ctx, vaultAllowed) {
  if (typeof path !== "string" || path.length === 0) {
    ctx.fail(at, 'a binding is { "path": "/some/path" }');
    return false;
  }
  if (path.length > MAX_PATH_CHARS || hasControlChars(path)) {
    ctx.fail(at, `a path is at most ${MAX_PATH_CHARS} characters with no control characters`);
    return false;
  }
  // One reading only: the canon's checks, the runtime and the browser's engine each follow a path, and they differed on
  // an empty segment, a trailing `/` and a `~` escape, so a path one of them could read another way is refused.
  const segments = (path.startsWith("/") ? path.slice(1) : path).split("/");
  if (segments.some((segment) => !PATH_SEGMENT.test(segment) || segment === "." || segment === "..")) {
    ctx.fail(
      at,
      "a path is plain segments after an optional /: letters, digits, _, - and ., with no empty segment, trailing /, ~ escape or space",
      '"/answers/email", or "name" inside a template',
    );
    return false;
  }
  if (!vaultAllowed && /(^|\/)__vault(\/|$)/.test(path)) {
    ctx.fail(
      at,
      "only a VaultField may bind under /__vault",
      "put the secret in a VaultField; nothing else may read or write that part of the data model",
    );
    return false;
  }
  for (const segment of path.split("/")) {
    if (PROTOTYPE_KEYS.has(segment)) {
      ctx.fail(at, `a path may not pass through ${segment}`);
      return false;
    }
  }
  return true;
}

/**
 * A dynamic value: a literal of `expected` ("string" | "number" | "boolean" |
 * "any"), a binding, or a call to a registered function returning it.
 * Returns the normalised value (calls get their returnType filled) or
 * undefined after recording an error.
 */
function checkDynamic(value, expected, at, ctx, depth = 0, options = {}) {
  if (isBinding(value)) {
    return checkPath(value.path, at + pointer("path"), ctx, options.vaultAllowed === true)
      ? { path: value.path }
      : undefined;
  }
  if (isCall(value)) {
    return checkCall(value, expected, at, ctx, depth);
  }
  if (expected === "string") {
    return checkString(value, at, options.max ?? LIMITS.maxTextChars, ctx) ? value : undefined;
  }
  if (expected === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      ctx.fail(at, "expected a number");
      return undefined;
    }
    return value;
  }
  if (expected === "boolean") {
    if (typeof value !== "boolean") {
      ctx.fail(at, "expected true or false");
      return undefined;
    }
    return value;
  }
  // "any": a JSON scalar or a flat array of them.
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "string" && !checkString(value, at, LIMITS.maxTextChars, ctx)) {
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (depth > MAX_EXPRESSION_DEPTH) {
      ctx.fail(at, `values nest at most ${MAX_EXPRESSION_DEPTH} deep`);
      return undefined;
    }
    if (value.length > LIMITS.maxListItems) {
      ctx.fail(at, `at most ${LIMITS.maxListItems} items`);
      return undefined;
    }
    const out = [];
    for (const [i, item] of value.entries()) {
      if (isPlainObject(item) && !isBinding(item) && !isCall(item)) {
        ctx.fail(at + pointer(i), "a context value may be a literal, a binding or a function call, not an object");
        return undefined;
      }
      const checked = checkDynamic(item, "any", at + pointer(i), ctx, depth + 1);
      if (checked === undefined) {
        return undefined;
      }
      out.push(checked);
    }
    return out;
  }
  ctx.fail(at, "expected a literal, a binding or a function call");
  return undefined;
}

/** A `{ call, args, returnType }` function call against FUNCTIONS. */
function checkCall(value, expected, at, ctx, depth) {
  if (depth > MAX_EXPRESSION_DEPTH) {
    ctx.fail(at, `function calls nest at most ${MAX_EXPRESSION_DEPTH} deep`);
    return undefined;
  }
  const { call } = value;
  if (!FUNCTIONS.includes(call)) {
    const hint =
      call === "regex"
        ? "regex is not available (it is unsafe in every published renderer); use length, numeric, email or required"
        : call === "openUrl"
          ? "openUrl is not available; use a Link component"
          : `one of ${FUNCTIONS.join(", ")}`;
    ctx.fail(at + pointer("call"), `unknown function "${call}"`, hint);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "call" && key !== "args" && key !== "returnType") {
      ctx.fail(at + pointer(key), `a function call has call, args and returnType, not ${key}`);
      return undefined;
    }
  }
  const returnType = FUNCTION_RETURN_TYPES[call];
  if (value.returnType !== undefined && value.returnType !== returnType) {
    if (!RETURN_TYPES.includes(value.returnType)) {
      ctx.fail(at + pointer("returnType"), `returnType must be one of ${RETURN_TYPES.join(", ")}`);
    } else {
      ctx.fail(at + pointer("returnType"), `${call} returns ${returnType}, not ${value.returnType}`);
    }
    return undefined;
  }
  if (expected !== "any" && expected !== returnType) {
    ctx.fail(at, `${call} returns ${returnType}; this property takes ${expected}`);
    return undefined;
  }
  const args = value.args === undefined ? {} : value.args;
  if (!isPlainObject(args)) {
    ctx.fail(at + pointer("args"), "args must be an object");
    return undefined;
  }
  const out = {};
  for (const key of Object.keys(args)) {
    if (PROTOTYPE_KEYS.has(key)) {
      ctx.fail(at + pointer("args", key), `${key} is not an argument name`);
      return undefined;
    }
    const argument = args[key];
    const argAt = at + pointer("args", key);
    if (isPlainObject(argument) && !isBinding(argument) && !isCall(argument)) {
      // A literal object argument, allowed by the schema (configuration).
      out[key] = argument;
      continue;
    }
    const checked = checkDynamic(argument, "any", argAt, ctx, depth + 1);
    if (checked === undefined) {
      return undefined;
    }
    out[key] = checked;
  }
  return { call, args: out, returnType };
}

/** Does this call tree use `regex` anywhere? Such a check is dropped rather than refused. */
function callsRegex(value, depth = 0) {
  if (depth > MAX_EXPRESSION_DEPTH || !isPlainObject(value)) {
    return false;
  }
  if (value.call === "regex") {
    return true;
  }
  const args = value.args;
  if (!isPlainObject(args)) {
    return false;
  }
  return Object.values(args).some((argument) =>
    Array.isArray(argument) ? argument.some((item) => callsRegex(item, depth + 1)) : callsRegex(argument, depth + 1),
  );
}

/**
 * The `checks` list: `{ condition, message }` items, with the protocol
 * document's own bare `{ call, args, message }` spelling lifted into that
 * shape. Returns the normalised list or undefined.
 */
function checkChecks(value, at, ctx) {
  if (!Array.isArray(value)) {
    ctx.fail(
      at,
      "checks must be an array",
      '[{ "condition": { "call": "required", "args": { "value": { "path": "/form/email" } } }, "message": "Email is required" }]',
    );
    return undefined;
  }
  if (value.length > LIMITS.maxListItems) {
    ctx.fail(at, `at most ${LIMITS.maxListItems} checks`);
    return undefined;
  }
  const out = [];
  for (const [i, item] of value.entries()) {
    const itemAt = at + pointer(i);
    if (!isPlainObject(item)) {
      ctx.fail(itemAt, "a check is { condition, message }");
      return undefined;
    }
    let condition = item.condition;
    let extra = Object.keys(item).filter((key) => key !== "condition" && key !== "message");
    if (condition === undefined && typeof item.call === "string") {
      condition = { call: item.call, args: item.args, returnType: item.returnType };
      extra = extra.filter((key) => key !== "call" && key !== "args" && key !== "returnType");
    }
    if (extra.length > 0) {
      ctx.fail(itemAt + pointer(extra[0]), `a check is { condition, message }, not ${extra[0]}`);
      return undefined;
    }
    if (condition === undefined) {
      ctx.fail(
        itemAt + pointer("condition"),
        "a check needs a condition",
        '{ "condition": { "call": "required", "args": { "value": { "path": "..." } } }, "message": "..." }',
      );
      return undefined;
    }
    if (typeof item.message !== "string" || item.message.length === 0) {
      ctx.fail(itemAt + pointer("message"), "a check needs a message to show when it fails");
      return undefined;
    }
    if (!checkString(item.message, itemAt + pointer("message"), LIMITS.maxLabelChars * 2, ctx)) {
      return undefined;
    }
    if (callsRegex(condition)) {
      continue; // dropped, see the header
    }
    const checked = checkDynamic(condition, "boolean", itemAt + pointer("condition"), ctx);
    if (checked === undefined) {
      return undefined;
    }
    out.push({ condition: checked, message: item.message });
  }
  return out;
}

/** An action: `{ event: { name, context? } }`. Local `functionCall` actions are refused. Returns the normalised action. */
function checkAction(value, at, ctx, actions) {
  if (!isPlainObject(value)) {
    ctx.fail(at, "an action is { event: { name, context? } }", '{ "event": { "name": "approve" } }');
    return undefined;
  }
  if (value.functionCall !== undefined) {
    ctx.fail(
      at + pointer("functionCall"),
      "local function-call actions are not available",
      "an action is an event the agent receives; for a link use a Link component",
    );
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "event") {
      ctx.fail(at + pointer(key), `an action is { event: { name, context? } }, not ${key}`);
      return undefined;
    }
  }
  const event = value.event;
  if (!isPlainObject(event) || typeof event.name !== "string") {
    ctx.fail(at + pointer("event"), "an event needs a name", '{ "event": { "name": "approve" } }');
    return undefined;
  }
  for (const key of Object.keys(event)) {
    if (key !== "name" && key !== "context") {
      ctx.fail(at + pointer("event", key), `an event has name and context, not ${key}`);
      return undefined;
    }
  }
  const nameAt = at + pointer("event", "name");
  if (hasControlChars(event.name) || event.name.length > 80) {
    ctx.fail(nameAt, "an action name is a short word");
    return undefined;
  }
  if (isReservedActionName(event.name)) {
    ctx.fail(nameAt, `"${event.name}" is reserved`, `reserved: ${RESERVED_ACTIONS.join(", ")}; pick another name`);
    return undefined;
  }
  if (!ACTION_NAME_PATTERN.test(event.name)) {
    ctx.fail(
      nameAt,
      `action name "${event.name}" does not match ${ACTION_NAME_PATTERN}`,
      "a lowercase letter, then letters, digits, _ or -, at most 40 characters",
    );
    return undefined;
  }
  const out = { event: { name: event.name } };
  if (event.context !== undefined) {
    if (!isPlainObject(event.context)) {
      ctx.fail(at + pointer("event", "context"), "context must be an object of values");
      return undefined;
    }
    const keys = Object.keys(event.context);
    if (keys.length > MAX_CONTEXT_KEYS) {
      ctx.fail(at + pointer("event", "context"), `at most ${MAX_CONTEXT_KEYS} context keys`);
      return undefined;
    }
    const context = {};
    for (const key of keys) {
      const keyAt = at + pointer("event", "context", key);
      if (PROTOTYPE_KEYS.has(key) || !ID_PATTERN.test(key)) {
        ctx.fail(keyAt, "a context key is a short identifier");
        return undefined;
      }
      const entry = event.context[key];
      if (isPlainObject(entry) && !isBinding(entry) && !isCall(entry)) {
        ctx.fail(keyAt, "a context value may be a literal, a binding or a function call, not an object");
        return undefined;
      }
      const checked = checkDynamic(entry, "any", keyAt, ctx);
      if (checked === undefined) {
        return undefined;
      }
      context[key] = checked;
    }
    out.event.context = context;
  }
  actions.add(event.name);
  return out;
}

/** A child reference: a string id. Resolution happens in the graph pass. */
function checkChild(value, at, ctx) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    ctx.fail(at, "a child is the id of another component", '"child": "body_column"');
    return undefined;
  }
  return value;
}

/** A child list: an array of ids or a `{ componentId, path }` template. */
function checkChildren(value, at, ctx) {
  if (Array.isArray(value)) {
    if (value.length > LIMITS.maxComponents) {
      ctx.fail(at, `at most ${LIMITS.maxComponents} children`);
      return undefined;
    }
    const out = [];
    for (const [i, item] of value.entries()) {
      const child = checkChild(item, at + pointer(i), ctx);
      if (child === undefined) {
        return undefined;
      }
      out.push(child);
    }
    return out;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (key !== "componentId" && key !== "path") {
        ctx.fail(
          at + pointer(key),
          "a template is { componentId, path }",
          '"children": { "componentId": "item_row", "path": "/items" }',
        );
        return undefined;
      }
    }
    const componentId = checkChild(value.componentId, at + pointer("componentId"), ctx);
    if (componentId === undefined) {
      return undefined;
    }
    if (!checkPath(value.path, at + pointer("path"), ctx, false)) {
      return undefined;
    }
    return { componentId, path: value.path };
  }
  ctx.fail(
    at,
    "children must be an array of ids or a template",
    '"children": ["a", "b"] or { "componentId": "row", "path": "/items" }',
  );
  return undefined;
}

/** Shared shape of an `{ label, value, description? }` option list, bounded by `max`; `withDescription` is ChoicePicker's. */
function checkOptionList(value, at, ctx, max, minItems, withDescription = false) {
  if (!Array.isArray(value)) {
    ctx.fail(at, "options must be an array of { label, value }", '[{ "label": "Email", "value": "email" }]');
    return undefined;
  }
  if (value.length < minItems || value.length > max) {
    ctx.fail(at, `between ${minItems} and ${max} options (got ${value.length})`);
    return undefined;
  }
  const out = [];
  for (const [i, item] of value.entries()) {
    const itemAt = at + pointer(i);
    if (!isPlainObject(item)) {
      ctx.fail(itemAt, "an option is { label, value }");
      return undefined;
    }
    for (const key of Object.keys(item)) {
      if (key !== "label" && key !== "value" && !(withDescription && key === "description")) {
        ctx.fail(
          itemAt + pointer(key),
          `an option is { label, value${withDescription ? ", description?" : ""} }, not ${key}`,
        );
        return undefined;
      }
    }
    const label = checkDynamic(item.label, "string", itemAt + pointer("label"), ctx, 0, { max: LIMITS.maxLabelChars });
    if (label === undefined) {
      return undefined;
    }
    if (!checkString(item.value, itemAt + pointer("value"), LIMITS.maxOptionValueChars, ctx)) {
      return undefined;
    }
    const option = { label, value: item.value };
    if (item.description !== undefined) {
      if (!checkString(item.description, itemAt + pointer("description"), LIMITS.maxFieldLabelChars, ctx)) {
        return undefined;
      }
      option.description = item.description;
    }
    out.push(option);
  }
  return out;
}

/** A list of string values, bounded in count and, optionally, per item. */
function checkStringList(value, at, ctx, max, itemMax = LIMITS.maxLabelChars) {
  if (!Array.isArray(value)) {
    ctx.fail(at, "expected an array of strings");
    return undefined;
  }
  if (value.length > max) {
    ctx.fail(at, `at most ${max} items`);
    return undefined;
  }
  for (const [i, item] of value.entries()) {
    if (!checkString(item, at + pointer(i), itemMax, ctx)) {
      return undefined;
    }
  }
  return [...value];
}

const MAX_PERSIST_TAGS = 20;
const MAX_PERSIST_TAG_CHARS = 40;

/** The VaultField `persist` block: what the vault stores a capture under when the user ticks "Save permanently". */
function checkPersist(value, at, ctx) {
  if (!isPlainObject(value)) {
    ctx.fail(
      at,
      "persist is { name, title?, description?, kind?, tags?, aliases?, label?, default? }",
      '{ "name": "stripe-api-key", "kind": "api-key" }',
    );
    return undefined;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const keyAt = at + pointer(key);
    const entry = value[key];
    switch (key) {
      case "name": {
        if (typeof entry !== "string" || !VAULT_NAME_PATTERN.test(entry)) {
          ctx.fail(keyAt, "a vault name is letters, digits, dot, dash or underscore, alphanumeric first, at most 128");
          return undefined;
        }
        out.name = entry;
        break;
      }
      case "title": {
        // The vault item's title defaults to the field's label, which is a
        // question held to maxFieldLabelChars; a real one ran to 99 characters.
        if (!checkString(entry, keyAt, LIMITS.maxFieldLabelChars, ctx)) {
          return undefined;
        }
        out.title = entry;
        break;
      }
      case "label": {
        if (!checkString(entry, keyAt, LIMITS.maxLabelChars, ctx)) {
          return undefined;
        }
        out.label = entry;
        break;
      }
      case "description": {
        if (!checkString(entry, keyAt, LIMITS.maxFieldLabelChars, ctx)) {
          return undefined;
        }
        out.description = entry;
        break;
      }
      case "kind": {
        if (!VAULT_ITEM_KINDS.includes(entry)) {
          const hint = typeof entry === "string" ? nearest(entry, VAULT_ITEM_KINDS) : null;
          ctx.fail(
            keyAt,
            `kind must be one of ${VAULT_ITEM_KINDS.join(", ")}`,
            hint ? `did you mean ${hint}?` : undefined,
          );
          return undefined;
        }
        out.kind = entry;
        break;
      }
      case "tags":
      case "aliases": {
        const list = checkStringList(entry, keyAt, ctx, MAX_PERSIST_TAGS, MAX_PERSIST_TAG_CHARS);
        if (list === undefined) {
          return undefined;
        }
        out[key] = list;
        break;
      }
      case "default": {
        if (typeof entry !== "boolean") {
          ctx.fail(keyAt, "default is true or false");
          return undefined;
        }
        out.default = entry;
        break;
      }
      default: {
        const hint = nearest(key, ["name", "title", "description", "kind", "tags", "aliases", "label", "default"]);
        ctx.fail(keyAt, `persist has no ${key}`, hint ? `did you mean ${hint}?` : undefined);
        return undefined;
      }
    }
  }
  if (out.name === undefined) {
    ctx.fail(at + pointer("name"), "persist needs a name to save under");
    return undefined;
  }
  return out;
}

/** One record of named fields with their expected kinds; unknown keys refused. */
function checkRecord(value, at, ctx, fields, what) {
  if (!isPlainObject(value)) {
    ctx.fail(at, `${what} is an object`);
    return undefined;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) {
      const hint = nearest(key, Object.keys(fields));
      ctx.fail(
        at + pointer(key),
        `${what} has no ${key}`,
        hint ? `did you mean ${hint}?` : `one of ${Object.keys(fields).join(", ")}`,
      );
      return undefined;
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    const present = value[key] !== undefined;
    if (!present) {
      if (field.required) {
        ctx.fail(at + pointer(key), `${what} needs ${key}`);
        return undefined;
      }
      continue;
    }
    const fieldAt = at + pointer(key);
    let checked;
    if (field.kind === "enum") {
      if (!field.enum.includes(value[key])) {
        const hint = typeof value[key] === "string" ? nearest(value[key], field.enum) : null;
        ctx.fail(fieldAt, `${key} must be one of ${field.enum.join(", ")}`, hint ? `did you mean ${hint}?` : undefined);
        return undefined;
      }
      checked = value[key];
    } else if (field.kind === "url") {
      checked = checkDynamic(value[key], "string", fieldAt, ctx, 0, { max: 2048 });
      if (checked !== undefined && typeof checked === "string" && !isAllowedMediaUrl(checked)) {
        ctx.fail(fieldAt, "a picture loads from https: only, and never an SVG");
        return undefined;
      }
    } else if (field.kind === "child") {
      checked = checkChild(value[key], fieldAt, ctx);
    } else if (field.kind === "object" && field.fields) {
      checked = checkInlineRecord(value[key], fieldAt, ctx, field.fields, `${what}'s ${key}`, key);
    } else {
      checked = checkDynamic(value[key], field.kind, fieldAt, ctx, 0, { max: field.max ?? LIMITS.maxLabelChars });
    }
    if (checked === undefined) {
      return undefined;
    }
    out[key] = checked;
  }
  return out;
}

/** What to write for a record held inside a record, by the field that holds it. */
const INLINE_RECORD_EXAMPLES = Object.freeze({
  badge: '{ "label": "Scheduled", "tone": "success" }',
});

/**
 * A record held inside another (a tab's badge): its own fields as literals, a
 * bare string read as its label, or the whole of it bound. A field inside it
 * may not bind on its own: the engine resolves a bound value, never a field
 * inside a literal one, so the whole record binds (`{ "path": "/weeks/0/badge" }`
 * over data holding `{ label, tone }`), as a Route's end does.
 */
function checkInlineRecord(value, at, ctx, fields, what, key) {
  const example = INLINE_RECORD_EXAMPLES[key];
  if (isBinding(value)) {
    return checkPath(value.path, at + pointer("path"), ctx, false) ? { path: value.path } : undefined;
  }
  if (typeof value === "string" && fields.label) {
    return checkString(value, at, fields.label.max ?? LIMITS.maxLabelChars, ctx) ? { label: value } : undefined;
  }
  if (!isPlainObject(value)) {
    ctx.fail(
      at,
      `${what} is { ${Object.entries(fields)
        .map(([name, spec]) => (spec.required ? name : `${name}?`))
        .join(", ")} }`,
      example,
    );
    return undefined;
  }
  for (const field of Object.keys(value)) {
    if (isBinding(value[field]) || isCall(value[field])) {
      ctx.fail(
        at + pointer(field),
        `${field} takes a literal here`,
        `bind the whole ${key} instead: "${key}": { "path": "/..." }, with ${example} in the data`,
      );
      return undefined;
    }
  }
  return checkRecord(value, at, ctx, fields, what);
}

/** A bounded list of records. */
function checkRecordList(value, at, ctx, fields, what, max, minItems = 0) {
  if (!Array.isArray(value)) {
    ctx.fail(at, `expected an array of ${what} objects`);
    return undefined;
  }
  if (value.length < minItems || value.length > max) {
    ctx.fail(at, `between ${minItems} and ${max} items (got ${value.length})`);
    return undefined;
  }
  const out = [];
  for (const [i, item] of value.entries()) {
    const checked = checkRecord(item, at + pointer(i), ctx, fields, what);
    if (checked === undefined) {
      return undefined;
    }
    out.push(checked);
  }
  return out;
}

const CHOICE_CARD_FIELDS = Object.freeze({
  value: p("string", { required: true, max: LIMITS.maxLabelChars }),
  title: p("string", { required: true, max: LIMITS.maxLabelChars }),
  description: p("string", { max: LIMITS.maxTextChars }),
  image: p("url"),
  alt: p("string", { max: LIMITS.maxLabelChars }),
  badge: p("string", { max: LIMITS.maxLabelChars }),
  tone: p("enum", { enum: TONES }),
  price: p("string", { max: LIMITS.maxLabelChars }),
  meta: p("string", { max: LIMITS.maxLabelChars }),
  icon: p("enum", { enum: ICONS }),
});

const STEP_FIELDS = Object.freeze({
  label: p("string", { required: true, max: LIMITS.maxLabelChars }),
  state: p("enum", { enum: ["todo", "current", "done", "error"] }),
  description: p("string", { max: LIMITS.maxLabelChars * 2 }),
});

const FACT_FIELDS = Object.freeze({
  label: p("string", { required: true, max: LIMITS.maxLabelChars }),
  value: p("any", { required: true }),
  icon: p("enum", { enum: ICONS }),
  tone: p("enum", { enum: TONES }),
});

/** A tab's pill (DECISIONS 67): a status beside its title, as the demo's week tiles carry ("Scheduled", "Ready for you"). */
const TAB_BADGE_FIELDS = Object.freeze({
  label: p("string", { required: true, max: LIMITS.maxLabelChars }),
  tone: p("enum", { enum: TONES }),
});

const TAB_FIELDS = Object.freeze({
  title: p("string", { required: true, max: LIMITS.maxLabelChars }),
  child: p("child", { required: true }),
  // A record of its own: literal fields, or the whole badge bound (`checkInlineRecord`).
  badge: p("object", { fields: TAB_BADGE_FIELDS }),
});

/** A form step's name (DECISIONS 67), drawn in the form's head after its count: "Step 1 of 3 · Account". */
const FORM_STEP_FIELDS = Object.freeze({
  title: p("string", { required: true, max: LIMITS.maxLabelChars }),
});

/**
 * `FormFlow.steps`: one `{ title }` per step, in the order of the form's
 * children; a bare string is a step's title, a small slip fixed. A title is
 * the step's name, written out: the prop is not a dynamic value the engine
 * resolves, so a binding inside it would draw as it is.
 */
function checkFormSteps(value, at, ctx) {
  if (!Array.isArray(value)) {
    ctx.fail(at, "steps is a list of { title }, one per step", '[{ "title": "Account" }, { "title": "Keys" }]');
    return undefined;
  }
  const records = value.map((step) => (typeof step === "string" ? { title: step } : step));
  for (const [i, step] of records.entries()) {
    if (isPlainObject(step) && (isBinding(step.title) || isCall(step.title))) {
      ctx.fail(
        at + pointer(i, "title"),
        "a step's title takes a literal here",
        'write the step\'s name, such as "Account"',
      );
      return undefined;
    }
  }
  return checkRecordList(records, at, ctx, FORM_STEP_FIELDS, "a step", MAX_STEPS, 1);
}

/** A Table's column (DECISIONS 86): its heading, the key its cells sit under in each row, and two layout hints. */
const TABLE_COLUMN_FIELDS = Object.freeze({
  label: p("string", { required: true, max: LIMITS.maxLabelChars }),
  key: p("string", { required: true, max: TABLE_KEY_MAX_CHARS }),
  align: p("enum", { enum: TABLE_ALIGNS }),
  width: p("enum", { enum: ["auto", "fill"] }),
});

const TABLE_COLUMNS_EXAMPLE = '[{ "label": "Team", "key": "team" }, { "label": "Pts", "key": "pts" }]';
const TABLE_ROW_EXAMPLE = '{ "team": "Arsenal", "pts": 72 }: each value under its column\'s key';
const TABLE_ROWS_EXAMPLE = '[{ "team": "Arsenal", "pts": 72 }, { "team": "Chelsea", "pts": 63 }]';
const TABLE_CELL_HINT =
  'a short text or a number, or { "value": "Promoted", "tone": "success" } for a pill, { "value": "Lufthansa", "mark": "LH" } for a mark before it';

/**
 * `Table.columns`: one `{ label, key, align?, width? }` per column, written out. The prop is not a dynamic value the
 * engine resolves, so a binding inside a column would draw as written and is refused; a key is a field name in each
 * row, each column its own.
 */
function checkTableColumns(value, at, ctx) {
  if (!Array.isArray(value)) {
    ctx.fail(at, "columns is a list of { label, key }, one per column", TABLE_COLUMNS_EXAMPLE);
    return undefined;
  }
  for (const [i, column] of value.entries()) {
    for (const field of isPlainObject(column) ? Object.keys(column) : []) {
      if (isBinding(column[field]) || isCall(column[field])) {
        ctx.fail(
          at + pointer(i, field),
          `a column's ${field} takes a literal here`,
          'write it out, such as "label": "Pts"',
        );
        return undefined;
      }
    }
  }
  const out = checkRecordList(value, at, ctx, TABLE_COLUMN_FIELDS, "a column", MAX_TABLE_COLUMNS, 1);
  if (out === undefined) {
    return undefined;
  }
  const seen = new Map();
  for (const [i, column] of out.entries()) {
    if (!column.label.trim()) {
      ctx.fail(at + pointer(i, "label"), "a column needs a heading", 'a word or two, such as "Pts" or "Balance"');
      return undefined;
    }
    if (!TABLE_KEY_PATTERN.test(column.key) || PROTOTYPE_KEYS.has(column.key)) {
      ctx.fail(
        at + pointer(i, "key"),
        `a column's key is the name its cells sit under in each row: letters, digits, _ or -, at most ${TABLE_KEY_MAX_CHARS}`,
        '"key": "pts"',
      );
      return undefined;
    }
    if (seen.has(column.key)) {
      ctx.fail(
        at + pointer(i, "key"),
        `two columns read the key ${column.key} (also column ${seen.get(column.key)})`,
        "give each column a key of its own",
      );
      return undefined;
    }
    seen.set(column.key, i);
  }
  return out;
}

/**
 * One Table cell, written or in the data: null or an empty text (nothing to draw), a short text, a number, or
 * `{ value, tone?, mark? }`. The cell's text is held to a label's length: a sentence is prose, which a Table never
 * holds. A binding inside a written cell would draw as written, so the whole rows bind instead.
 */
function checkTableCell(value, at, ctx) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      ctx.fail(at, "a cell's number must be finite", TABLE_CELL_HINT);
      return undefined;
    }
    return value;
  }
  if (typeof value === "string") {
    const before = ctx.errors.length;
    if (!checkString(value, at, LIMITS.maxLabelChars, ctx)) {
      if (ctx.errors.length > before) {
        ctx.errors[ctx.errors.length - 1].hint ??=
          "a cell holds a short value; a sentence goes in a list of rows, never a table";
      }
      return undefined;
    }
    return value;
  }
  if (isBinding(value) || isCall(value)) {
    ctx.fail(
      at,
      "a cell takes a literal here",
      'bind the whole rows instead: "rows": { "path": "/rows" }, with the records in the data',
    );
    return undefined;
  }
  if (!isPlainObject(value)) {
    ctx.fail(at, "a cell is a short text or a number", TABLE_CELL_HINT);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "value" && key !== "tone" && key !== "mark") {
      ctx.fail(at + pointer(key), `a cell has no ${key}`, TABLE_CELL_HINT);
      return undefined;
    }
    if (isBinding(value[key]) || isCall(value[key])) {
      ctx.fail(
        at + pointer(key),
        "a cell takes a literal here",
        'bind the whole rows instead: "rows": { "path": "/rows" }, with the records in the data',
      );
      return undefined;
    }
  }
  const cell = {};
  if (typeof value.value === "number" ? !Number.isFinite(value.value) : typeof value.value !== "string") {
    ctx.fail(at + pointer("value"), "a cell's value is a short text or a number", TABLE_CELL_HINT);
    return undefined;
  }
  if (typeof value.value === "string" && !checkString(value.value, at + pointer("value"), LIMITS.maxLabelChars, ctx)) {
    return undefined;
  }
  cell.value = value.value;
  if (value.tone !== undefined) {
    if (!TONES.includes(value.tone)) {
      const hint = typeof value.tone === "string" ? nearest(value.tone, TONES) : null;
      ctx.fail(
        at + pointer("tone"),
        `tone must be one of ${TONES.join(", ")}`,
        hint ? `did you mean ${hint}?` : undefined,
      );
      return undefined;
    }
    cell.tone = value.tone;
  }
  if (value.mark !== undefined) {
    const mark = typeof value.mark === "string" ? value.mark.trim() : "";
    if (!mark || mark.length > MARK_MAX_CHARS || hasControlChars(mark)) {
      ctx.fail(at + pointer("mark"), `a mark carries one to ${MARK_MAX_CHARS} characters`, PROP_HINTS["Mark.code"]);
      return undefined;
    }
    cell.mark = mark;
  }
  return cell;
}

/**
 * A Table's rows against its columns, normalised: each row a record holding a cell under a column's key. Written in
 * the card (`written`), a row may also be a list of cells in column order, one per column, which is stored as the
 * record it means (a small slip, ruling 16), and a key no column reads is refused as the typo it is. Bound to the data
 * a row is a record and may carry more than the table shows (a link, an id). Either way a column whose key no row
 * carries is a typo that would draw an empty column, and is refused; a cell left null is a value nobody has, drawn
 * as nothing (a score before kick-off). Returns the rows, or undefined at the first error.
 */
function checkTableRows(rows, columns, at, ctx, written) {
  const keys = columns.map((column) => column.key);
  const out = [];
  for (const [i, row] of rows.entries()) {
    const rowAt = at + pointer(i);
    let record = row;
    if (Array.isArray(row) && written) {
      if (row.length !== keys.length) {
        ctx.fail(
          rowAt,
          `a row written as a list has one cell per column: ${keys.length} columns, ${row.length} cells`,
          `write it as ${TABLE_ROW_EXAMPLE}, leaving out what you do not have`,
        );
        return undefined;
      }
      record = Object.fromEntries(keys.map((key, index) => [key, row[index]]));
    } else if (!isPlainObject(row)) {
      ctx.fail(rowAt, "a row is a record of its cells, keyed by the columns' keys", TABLE_ROW_EXAMPLE);
      return undefined;
    }
    const normalised = {};
    for (const key of Object.keys(record)) {
      if (!keys.includes(key)) {
        if (written) {
          const hint = nearest(key, keys);
          ctx.fail(
            rowAt + pointer(key),
            `no column reads ${key}`,
            hint ? `did you mean ${hint}?` : `the columns' keys are ${keys.join(", ")}`,
          );
          return undefined;
        }
        continue;
      }
      const cell = checkTableCell(
        record[key],
        Array.isArray(row) ? rowAt + pointer(keys.indexOf(key)) : rowAt + pointer(key),
        ctx,
      );
      if (cell === undefined) {
        return undefined;
      }
      normalised[key] = cell;
    }
    out.push(written ? normalised : row);
  }
  for (const [i, key] of keys.entries()) {
    if (out.length > 0 && !out.some((row) => Object.prototype.hasOwnProperty.call(row, key))) {
      // The keys the rows carry that no column reads: where a mistyped column key's cells are.
      const carried = written
        ? []
        : [...new Set(out.flatMap((row) => Object.keys(row)))].filter((name) => !keys.includes(name));
      const hint = nearest(key, written ? [] : carried);
      ctx.fail(
        written ? at.replace(/\/rows$/, "") + pointer("columns", i, "key") : at,
        `no row has the key ${key}, so its column would be empty`,
        hint
          ? `did you mean ${hint}?`
          : written
            ? "leave the column out, or put each row's value under its key (null where nobody has one)"
            : `leave the column out, or give its key as the rows carry it${carried.length ? ` (${carried.slice(0, 8).join(", ")})` : ""}`,
      );
      return undefined;
    }
  }
  return out;
}

/** A Chart's point (DECISIONS 92): a short label and its value. */
const CHART_POINT_FIELDS = Object.freeze({
  label: p("string", { required: true, max: CHART_LABEL_MAX_CHARS }),
  value: p("number", { required: true }),
});

const CHART_POINT_HINT = '{ "label": "Groceries", "value": 420 }: a short label and a number, the unit in unit';
const CHART_POINTS_EXAMPLE = '[{ "label": "Groceries", "value": 420 }, { "label": "Rent", "value": 1100 }]';
const CHART_SERIES_HINT =
  '"series": ["This year", "Last year"]: the name of the line of points, then of the line of compare';
const CHART_COMPARE_HINT =
  "compare takes points' labels in points' order, each once; leave out a label the second line has no value for";
const CHART_COMPARE_EXAMPLE =
  '[{ "label": "Jan", "value": 1180 }, { "label": "Feb", "value": 1020 }] under the labels of points';

/**
 * One Chart point, written in the card or read from the data (`written` false): a record of a label (a short text, or
 * a number such as a year, stored as its digits) and a finite value. Written, a key it does not take is refused with
 * the nearest, and a binding inside it too, since it would draw as written (the whole list, `prop`, binds); in the
 * data a point may carry more (an id, a date), which the chart leaves alone. A point's own `compare`, the second
 * line's shape before it was a list of its own, is refused with the way to it. Returns the point as stored, or
 * undefined at the first error.
 */
function checkChartPoint(point, at, ctx, written, prop) {
  if (!isPlainObject(point)) {
    ctx.fail(at, "a point is { label, value }", CHART_POINT_HINT);
    return undefined;
  }
  for (const key of Object.keys(point)) {
    if (!written) {
      break;
    }
    if (!Object.prototype.hasOwnProperty.call(CHART_POINT_FIELDS, key)) {
      const hint =
        key === "compare"
          ? "a second line is the Chart's own compare, a list of { label, value } under these labels, with series naming the two lines"
          : nearest(key, Object.keys(CHART_POINT_FIELDS));
      ctx.fail(
        at + pointer(key),
        `a point has no ${key}`,
        key === "compare" ? hint : hint ? `did you mean ${hint}?` : CHART_POINT_HINT,
      );
      return undefined;
    }
    if (isBinding(point[key]) || isCall(point[key])) {
      ctx.fail(
        at + pointer(key),
        "a point takes a literal here",
        `bind the whole ${prop} instead: "${prop}": { "path": "/${prop}" }, with the records in the data`,
      );
      return undefined;
    }
  }
  const label = typeof point.label === "number" && Number.isFinite(point.label) ? String(point.label) : point.label;
  if (typeof label !== "string" || !label.trim()) {
    ctx.fail(at + pointer("label"), "a point needs a label", 'a category or a moment, such as "Groceries" or "Week 3"');
    return undefined;
  }
  if (!checkString(label, at + pointer("label"), CHART_LABEL_MAX_CHARS, ctx)) {
    ctx.errors[ctx.errors.length - 1].hint ??=
      "a short label by its bar or under its point; the longer name goes in the caption";
    return undefined;
  }
  if (typeof point.value !== "number" || !Number.isFinite(point.value)) {
    ctx.fail(
      at + pointer("value"),
      "a point's value is a number",
      'a number such as 420, not "£420": the unit goes in unit',
    );
    return undefined;
  }
  return { label, value: point.value };
}

/**
 * A Chart's points against its kind, written in the card or bound in the data: at most the kind's CHART_MAX_POINTS
 * (a refusal with the way out, never a cut), each a point `checkChartPoint` takes, and on a bar chart each bar its own
 * label. A line's second series (`prop` "compare") is held the same way, at the line's cap. `refuse` reports an
 * over-long list the way the caller reports a cap. Returns the points, or undefined.
 */
function checkChartPoints(points, kind, at, ctx, written, refuse, prop = "points") {
  const cap = CHART_MAX_POINTS[kind];
  if (points.length > cap) {
    refuse(cap);
    return undefined;
  }
  const out = [];
  const labels = new Map();
  for (const [i, point] of points.entries()) {
    const checked = checkChartPoint(point, at + pointer(i), ctx, written, prop);
    if (checked === undefined) {
      return undefined;
    }
    if (kind === "bar" && labels.has(checked.label)) {
      ctx.fail(
        at + pointer(i, "label"),
        `two bars are labelled ${checked.label} (also point ${labels.get(checked.label)})`,
        "give each bar a label of its own",
      );
      return undefined;
    }
    labels.set(checked.label, i);
    out.push(checked);
  }
  return out;
}

/**
 * A line's second series against its first (lanes/chart.md, "Second series"), written or in the data: each point of
 * `compare` is labelled as a point of `points` after the one the point before it took, as `readChart` lays them, so
 * the second line never draws at a label the first has not got, nor runs back along it. A label of points that
 * compare leaves out is a gap in the second line. `at` is where compare's points are reported. Returns true, or false
 * at the first point out of line.
 */
function alignChartCompare(points, compare, at, ctx) {
  const labels = points.map((point) => chartText(point.label));
  let from = 0;
  for (const [i, point] of compare.entries()) {
    const label = chartText(point.label);
    const index = labels.indexOf(label, from);
    if (index < 0) {
      const known = labels.includes(label);
      const hint = known ? undefined : nearest(label, labels);
      ctx.fail(
        at + pointer(i, "label"),
        known ? `${label} is out of points' order, or taken twice` : `points has no point labelled ${label}`,
        hint ? `did you mean ${hint}?` : CHART_COMPARE_HINT,
      );
      return false;
    }
    from = index + 1;
  }
  return true;
}

/**
 * The record-list props, field by field: what each record of `Tabs.tabs`,
 * `ChoiceCards.options`, `Stepper.steps`, `FactList.facts`, `FormFlow.steps`,
 * `Table.columns`, `Chart.points`, `Flow.nodes`, `Flow.edges`, `Timeline.rows`
 * and `Timeline.milestones` may hold.
 */
const FLOW_NODE_FIELDS = /* @__PURE__ */ (() =>
  Object.freeze({
    id: p("string", { required: true, max: 32 }),
    label: p("string", { required: true, max: FLOW_NODE_LABEL_MAX_CHARS }),
    sublabel: p("string", { max: FLOW_NODE_SUBLABEL_MAX_CHARS }),
    tone: p("enum", { enum: TONES }),
    status: p("enum", { enum: FLOW_NODE_STATUSES }),
    icon: p("enum", { enum: ICONS }),
  }))();

const FLOW_EDGE_FIELDS = /* @__PURE__ */ (() =>
  Object.freeze({
    from: p("string", { required: true, max: 32 }),
    to: p("string", { required: true, max: 32 }),
    label: p("string", { max: FLOW_EDGE_LABEL_MAX_CHARS }),
    tone: p("enum", { enum: TONES }),
    style: p("enum", { enum: FLOW_EDGE_STYLES }),
  }))();

const TIMELINE_ROW_FIELDS = /* @__PURE__ */ (() =>
  Object.freeze({
    label: p("string", { required: true, max: TIMELINE_LABEL_MAX_CHARS }),
    sublabel: p("string", { max: TIMELINE_SUBLABEL_MAX_CHARS }),
    group: p("string", { max: TIMELINE_GROUP_MAX_CHARS }),
    start: p("any", { required: true }),
    end: p("any"),
    progress: p("number"),
    tone: p("enum", { enum: TONES }),
    milestone: p("boolean"),
  }))();

const TIMELINE_MILESTONE_FIELDS = /* @__PURE__ */ (() =>
  Object.freeze({
    label: p("string", { required: true, max: TIMELINE_MILESTONE_LABEL_MAX_CHARS }),
    at: p("any", { required: true }),
    tone: p("enum", { enum: TONES }),
  }))();

export const RECORD_FIELDS = Object.freeze({
  "ChoiceCards.options": CHOICE_CARD_FIELDS,
  "Stepper.steps": STEP_FIELDS,
  "FactList.facts": FACT_FIELDS,
  "Tabs.tabs": TAB_FIELDS,
  "FormFlow.steps": FORM_STEP_FIELDS,
  "Table.columns": TABLE_COLUMN_FIELDS,
  "Chart.points": CHART_POINT_FIELDS,
  "Chart.compare": CHART_POINT_FIELDS,
  "Flow.nodes": FLOW_NODE_FIELDS,
  "Flow.edges": FLOW_EDGE_FIELDS,
  "Timeline.rows": TIMELINE_ROW_FIELDS,
  "Timeline.milestones": TIMELINE_MILESTONE_FIELDS,
});

/** A Route's start or end: what it is called (a time, a place) and what goes under it. In a pure thunk: see LIST_CAP_HINTS. */
const ROUTE_END_FIELDS = /* @__PURE__ */ (() =>
  Object.freeze({
    label: p("string", { required: true, max: LIMITS.maxLabelChars }),
    sublabel: p("string", { max: LIMITS.maxLabelChars }),
  }))();

/**
 * `Route.from` or `Route.to`: `{ label, sublabel? }` of literal strings, a bare
 * string read as the label. A field may not bind on its own: the engine
 * resolves a bound prop, never a field inside a literal one, so the whole end
 * binds (`{ "path": "from" }` over a list item holding `{ label, sublabel }`).
 */
function routeEnd(prop) {
  const example =
    prop === "from" ? '{ "label": "07:15", "sublabel": "LHR" }' : '{ "label": "10:05", "sublabel": "MUC" }';
  return (value, at, ctx) => {
    if (typeof value === "string") {
      return checkString(value, at, LIMITS.maxLabelChars, ctx) ? { label: value } : undefined;
    }
    if (!isPlainObject(value)) {
      ctx.fail(at, `a route's ${prop} is { label, sublabel? }`, example);
      return undefined;
    }
    for (const key of Object.keys(value)) {
      if (isBinding(value[key]) || isCall(value[key])) {
        ctx.fail(
          at + pointer(key),
          `${key} takes a literal string here`,
          `bind the whole end instead: "${prop}": { "path": "${prop}" }, with { label, sublabel } in the data`,
        );
        return undefined;
      }
    }
    return checkRecord(value, at, ctx, ROUTE_END_FIELDS, `a route's ${prop}`);
  };
}

/** A reveal's fields (DECISIONS 88). */
const REVEAL_FIELDS = Object.freeze(["answer", "note"]);
const REVEAL_SHAPE = "a reveal is { answer, note? }";

/**
 * `ChoiceCards.reveal`, written in the card or bound in the data: `{ answer, note? }`. The answer is the right option's
 * value, or a list of one to MAX_CHOICE_CARDS of them, each once; the note one line on why, as long as a field's
 * label. A field may not bind on its own (the engine resolves a bound prop, never a field inside a literal one), so the
 * whole reveal binds, as a Route's end does. Returns the reveal, or undefined at the first error.
 */
function checkRevealShape(value, at, ctx) {
  if (!isPlainObject(value)) {
    ctx.fail(at, `${REVEAL_SHAPE}: the right option's value and one line on why`, PROP_HINTS["ChoiceCards.reveal"]);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_KEYS.has(key)) {
      ctx.fail(at + pointer(key), `${key} is not a reveal field`, REVEAL_SHAPE);
      return undefined;
    }
    if (!REVEAL_FIELDS.includes(key)) {
      const hint = nearest(key, REVEAL_FIELDS);
      ctx.fail(at + pointer(key), `a reveal has no ${key}`, hint ? `did you mean ${hint}?` : REVEAL_SHAPE);
      return undefined;
    }
    if (isBinding(value[key]) || isCall(value[key])) {
      ctx.fail(at + pointer(key), "bind the whole reveal", '"reveal": { "path": "/reveal" }');
      return undefined;
    }
  }
  const answerAt = at + pointer("answer");
  const answerOf = (item, itemAt) => {
    if (!checkString(item, itemAt, LIMITS.maxLabelChars, ctx)) {
      return false;
    }
    if (!item.trim()) {
      ctx.fail(itemAt, "an answer is the right option's value, never empty");
      return false;
    }
    return true;
  };
  const { answer } = value;
  let out;
  if (answer === undefined) {
    ctx.fail(answerAt, "a reveal needs answer: the right option's value", PROP_HINTS["ChoiceCards.reveal"]);
    return undefined;
  }
  if (typeof answer === "string") {
    if (!answerOf(answer, answerAt)) {
      return undefined;
    }
    out = { answer };
  } else if (Array.isArray(answer)) {
    if (answer.length < 1 || answer.length > MAX_CHOICE_CARDS) {
      ctx.fail(answerAt, `between 1 and ${MAX_CHOICE_CARDS} answers (got ${answer.length})`);
      return undefined;
    }
    const seen = new Set();
    for (const [i, item] of answer.entries()) {
      if (!answerOf(item, answerAt + pointer(i))) {
        return undefined;
      }
      if (seen.has(item)) {
        ctx.fail(answerAt + pointer(i), `"${item}" is given twice`);
        return undefined;
      }
      seen.add(item);
    }
    out = { answer: [...answer] };
  } else {
    ctx.fail(answerAt, "an answer is the right option's value, or a list of them with multipleSelection");
    return undefined;
  }
  if (value.note !== undefined) {
    if (!checkString(value.note, at + pointer("note"), LIMITS.maxFieldLabelChars, ctx)) {
      return undefined;
    }
    out.note = value.note;
  }
  return out;
}

/**
 * The structured ("object") props, each with its own shape. A `{ path }`
 * binding stands in for any of them that the spec marks bindable; the
 * literal shapes are what this table checks.
 */
const OBJECT_SHAPES = Object.freeze({
  // At least one option is held once the props are read (`checkProps`): a list of files may offer none.
  "ChoicePicker.options": (value, at, ctx) => checkOptionList(value, at, ctx, LIMITS.maxListItems, 0, true),
  "ChoicePicker.value": (value, at, ctx) =>
    checkStringList(value, at, ctx, LIMITS.maxListItems, LIMITS.maxOptionValueChars),
  "ChoiceCards.options": (value, at, ctx) =>
    checkRecordList(value, at, ctx, CHOICE_CARD_FIELDS, "a choice card", MAX_CHOICE_CARDS, 1),
  "ChoiceCards.value": (value, at, ctx) =>
    typeof value === "string"
      ? checkString(value, at, LIMITS.maxLabelChars, ctx)
        ? value
        : undefined
      : checkStringList(value, at, ctx, MAX_CHOICE_CARDS),
  "ChoiceCards.reveal": checkRevealShape,
  // A deck's value: the chosen card's, a string as before; the marks a deck that turns over is given are the person's,
  // so a record written in the card is refused.
  "CardStack.value": (value, at, ctx) => {
    if (typeof value === "string" || isCall(value)) {
      return checkDynamic(value, "string", at, ctx, 0, { max: LIMITS.maxLabelChars });
    }
    if (isPlainObject(value)) {
      ctx.fail(at, "the marks are the person's: bind value", '"value": { "path": "/marks" }');
      return undefined;
    }
    ctx.fail(at, "expected a string");
    return undefined;
  },
  "Stepper.steps": (value, at, ctx) => checkRecordList(value, at, ctx, STEP_FIELDS, "a step", MAX_STEPS, 1),
  "FactList.facts": (value, at, ctx) => checkRecordList(value, at, ctx, FACT_FIELDS, "a fact", LIMITS.maxListItems, 1),
  "Tabs.tabs": (value, at, ctx) => checkRecordList(value, at, ctx, TAB_FIELDS, "a tab", MAX_TABS, 1),
  "FormFlow.steps": checkFormSteps,
  "Table.columns": checkTableColumns,
  // A Table's written rows: the list here; each row against the columns once both are read (`checkTableLiterals`).
  "Table.rows": (value, at, ctx) => {
    if (!Array.isArray(value)) {
      ctx.fail(
        at,
        "rows is a list of records, one per row",
        `${TABLE_ROWS_EXAMPLE}, or { "path": "/rows" } over them in the data`,
      );
      return undefined;
    }
    if (value.length < 1 || value.length > LIMITS.maxListItems) {
      ctx.fail(at, `between 1 and ${LIMITS.maxListItems} rows (got ${value.length})`);
      return undefined;
    }
    return value;
  },
  // A Chart's written points: the list here; each point and the kind's cap once the kind is read (`checkChartLiterals`).
  "Chart.points": (value, at, ctx) => {
    if (!Array.isArray(value) || value.length < 1) {
      ctx.fail(
        at,
        "points is a list of { label, value }, one per bar or per point of the line",
        `${CHART_POINTS_EXAMPLE}, or { "path": "/points" } over them in the data`,
      );
      return undefined;
    }
    return value;
  },
  // A line's second series, written: the list here; each point, the cap and its labels against points' in `checkChartLiterals`.
  "Chart.compare": (value, at, ctx) => {
    if (!Array.isArray(value) || value.length < 1) {
      ctx.fail(
        at,
        "compare is the second line's points, a list of { label, value }",
        `${CHART_COMPARE_EXAMPLE}, or { "path": "/lastYear" } over them in the data`,
      );
      return undefined;
    }
    return value;
  },
  // Series names for multi-series Charts (line+compare: 2, groupedBar: 2..4, stackedBar: 2..5); kind-specific count
  // and uniqueness rules are enforced in `checkChartLiterals` and `checkChartInData`.
  "Chart.series": (value, at, ctx) => {
    const names = checkStringList(value, at, ctx, CHART_MAX_SERIES.stackedBar, CHART_SERIES_MAX_CHARS);
    if (names === undefined) {
      return undefined;
    }
    return names;
  },
  "OrgChart.root": (value, at, ctx) => {
    if (!isPlainObject(value)) {
      ctx.fail(at, "root is { title, subtitle?, note?, badge?, tone?, children? }", ORG_CHART_EXAMPLE);
      return undefined;
    }
    return value;
  },
  "Flow.nodes": (value, at, ctx) => {
    if (!Array.isArray(value)) {
      ctx.fail(at, "nodes is a list of { id, label, sublabel?, tone?, status?, icon? }", FLOW_NODES_EXAMPLE);
      return undefined;
    }
    return value;
  },
  "Flow.edges": (value, at, ctx) => {
    if (!Array.isArray(value)) {
      ctx.fail(at, "edges is a list of { from, to, label?, tone?, style? }", FLOW_EDGES_EXAMPLE);
      return undefined;
    }
    return value;
  },
  "Timeline.rows": (value, at, ctx) => {
    if (!Array.isArray(value)) {
      ctx.fail(at, "rows is a list of { label, start, end?, progress?, tone?, milestone? }", TIMELINE_ROWS_EXAMPLE);
      return undefined;
    }
    return value;
  },
  "Timeline.milestones": (value, at, ctx) => {
    if (!Array.isArray(value)) {
      ctx.fail(at, "milestones is a list of { label, at, tone? }", TIMELINE_MILESTONES_EXAMPLE);
      return undefined;
    }
    return value;
  },
  "KeyValueField.value": (value, at, ctx) => {
    if (!isPlainObject(value)) {
      ctx.fail(at, "a key-value value is an object of strings", '{ "host": "example.com" }');
      return undefined;
    }
    const keys = Object.keys(value);
    if (keys.length > LIMITS.maxListItems) {
      ctx.fail(at, `at most ${LIMITS.maxListItems} entries`);
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      if (
        PROTOTYPE_KEYS.has(key) ||
        !checkString(key, at, LIMITS.maxLabelChars, ctx) ||
        !checkString(value[key], at + pointer(key), LIMITS.maxTextChars, ctx)
      ) {
        return undefined;
      }
      out[key] = value[key];
    }
    return out;
  },
  "KeyValueField.keys": (value, at, ctx) => checkStringList(value, at, ctx, LIMITS.maxListItems),
  "SortableList.value": (value, at, ctx) => checkStringList(value, at, ctx, LIMITS.maxListItems),
  "Segmented.options": (value, at, ctx) => checkOptionList(value, at, ctx, MAX_SEGMENTS, 2),
  "VaultField.persist": checkPersist,
  "Route.from": routeEnd("from"),
  "Route.to": routeEnd("to"),
  accessibility: (value, at, ctx) =>
    checkRecord(
      value,
      at,
      ctx,
      { label: p("string", { max: LIMITS.maxLabelChars }), description: p("string", { max: LIMITS.maxTextChars }) },
      "accessibility",
    ),
});

/** What to write instead, for a prop whose kind check failed in the usual way. */
const PROP_HINTS = Object.freeze({
  "Mark.code": `one to ${MARK_MAX_CHARS} characters: a carrier's code ("BA") or initials ("JS"); a name goes in a Text beside it`,
  "Mark.image":
    "the https address of a logo, drawn in place of the letters once it loads; leave it out for the letters",
  "ChoiceCards.detail":
    '{ "componentId": "place-detail", "path": "/rows" }: one component repeated per option, as the rows are',
  "ChoiceCards.reveal":
    '{ "answer": "canberra", "note": "Chosen in 1908 as a compromise between Sydney and Melbourne." }',
  "CardStack.back": '{ "componentId": "back", "path": "/cards" }',
  "Route.from": '{ "label": "07:15", "sublabel": "LHR" }: where the journey starts',
  "Route.to": '{ "label": "10:05", "sublabel": "MUC" }: where it ends',
  "Route.stops": 'a count such as 1, or a short label such as "Direct"',
  "Route.duration": 'a short label such as "1h 50m"',
  "Rating.value": 'a number such as 4.6; words such as "Excellent" go in label',
  "Rating.count": "the number of reviews, such as 1204; the card formats it",
  "Rating.scale": `leave it out for ${RATING_DEFAULT_SCALE} stars; ${RATING_MAX_SCALE} for a score out of ${RATING_MAX_SCALE}`,
  "Stepper.progress": "a share from 0 to 1, such as 0.75 for 3 of 4 steps done",
  "Card.href":
    'the page the card is about: "https://..." or a path in Arc such as /chat/..., or { "path": "href" } per item',
  "Chart.kind":
    '"bar" for categories, "line" for values over time, "groupedBar" or "stackedBar" for multi-series bars, or "sparkline" for a mini KPI trend',
  "Chart.unit": 'a currency sign drawn before the figures ("£"), or what follows them ("%", "kg", "votes")',
  "Chart.series": CHART_SERIES_HINT,
  "OrgChart.root": '{ "title": "CEO", "subtitle": "Executive", "children": [{ "title": "Engineering" }] }',
  "Flow.nodes": '[{ "id": "draft", "label": "Draft" }, { "id": "review", "label": "Review" }]',
  "Flow.edges": '[{ "from": "draft", "to": "review", "label": "Submit" }]',
  "Timeline.rows": '[{ "label": "Design", "start": "2026-12-04", "end": "2026-12-08", "progress": 0.5 }]',
  "Timeline.milestones": '[{ "label": "Launch", "at": "2026-12-16", "tone": "success" }]',
  "Meter.value": "a non-negative number (may exceed max for over-quota); show negative changes in a Badge or Chart",
  "Meter.max": "a positive number greater than 0, such as 100 or 10",
});

/**
 * Small slips normalised before a prop's kind is checked (ruling 16): a
 * Route's count of stops written as a number is stored as its digits, and a
 * Timeline's numeric `today` is stored as its decimal digits so the engine's
 * string schema takes it and `readTimeline` reads it back cleanly.
 */
function normaliseProp(name, key, value, at, ctx) {
  if (name === "Mark" && key === "code" && typeof value === "string") {
    return value.trim();
  }
  if (name === "Route" && key === "stops" && typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 999) {
      ctx.fail(at, "a count of stops is a whole number, 0 or more", 'or a short label such as "Direct"');
      return undefined;
    }
    return String(value);
  }
  if (name === "Timeline" && key === "today" && typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      ctx.fail(at, "today must be an ISO date or a non-negative number", 'use "2026-12-08" or a number >= 0');
      return undefined;
    }
    return String(value);
  }
  return value;
}

/**
 * A Mark's literals (DECISIONS 67): a code of one to MARK_MAX_CHARS characters
 * once trimmed (the cap itself is the prop's `max`), and a logo that loads
 * from https only, never an SVG, as a picture does. A bound code is the
 * renderer's to cut to the cap; a bound logo is checked where it is drawn.
 */
function checkMarkLiterals(out, propAt, ctx) {
  if (out.code === "") {
    ctx.fail(propAt("code"), `a Mark carries one to ${MARK_MAX_CHARS} characters`, PROP_HINTS["Mark.code"]);
    return false;
  }
  if (typeof out.image === "string" && !isAllowedMediaUrl(out.image)) {
    ctx.fail(propAt("image"), "a logo loads from https: only, and never an SVG", PROP_HINTS["Mark.image"]);
    return false;
  }
  return true;
}

/**
 * A Rating's literals: the scale a whole number from 1 to RATING_MAX_SCALE, the
 * value on it, the count a whole number. A bound value is the renderer's to
 * clamp; a literal out of range is a slip the model can fix, so it is refused.
 */
function checkRatingLiterals(out, propAt, ctx) {
  const { scale, value, count } = out;
  if (typeof scale === "number" && !(Number.isInteger(scale) && scale >= 1 && scale <= RATING_MAX_SCALE)) {
    ctx.fail(
      propAt("scale"),
      `scale is a whole number from 1 to ${RATING_MAX_SCALE} (got ${scale})`,
      PROP_HINTS["Rating.scale"],
    );
    return false;
  }
  const top = typeof scale === "number" ? scale : RATING_DEFAULT_SCALE;
  if (typeof value === "number" && (value < 0 || value > top)) {
    const hint =
      value < 0
        ? "a rating is 0 or more"
        : value > RATING_MAX_SCALE
          ? `a score out of more than ${RATING_MAX_SCALE}, or a percentage, is a Text`
          : typeof scale === "number"
            ? "set scale to the top of the score's own scale"
            : `a score out of ${RATING_MAX_SCALE} sets "scale": ${RATING_MAX_SCALE}`;
    ctx.fail(propAt("value"), `value is from 0 to ${top} (got ${value})`, hint);
    return false;
  }
  if (typeof count === "number" && !(Number.isInteger(count) && count >= 0)) {
    ctx.fail(
      propAt("count"),
      `count is a whole number of reviews, 0 or more (got ${count})`,
      "1204, not 1.2k; the card formats it",
    );
    return false;
  }
  return true;
}

/**
 * A Stepper's literal progress: a share from 0 to 1. A count of steps done is
 * the likeliest slip, and the hint turns the count into its share; it is not
 * read as a count, since 1 would then mean both "all done" and "one done".
 */
function checkStepperLiterals(out, propAt, ctx) {
  const { progress, steps } = out;
  if (typeof progress === "number" && (progress < 0 || progress > 1)) {
    const total = Array.isArray(steps) ? steps.length : 0;
    const count = Number.isInteger(progress) && progress > 1 && total > 0 && progress <= total;
    const hint = count
      ? `${progress} of ${total} steps done is ${Math.round((progress / total) * 100) / 100}; leave progress out for no bar`
      : "a share such as 0.75 (3 of 4 steps done); leave progress out for no bar";
    ctx.fail(propAt("progress"), `progress is a share from 0 to 1 (got ${progress})`, hint);
    return false;
  }
  return true;
}

/**
 * A Table's written rows (DECISIONS 86), each against the columns: stored as records keyed by the columns' keys.
 * Bound rows are the data's, held to the same rules by `checkBoundLists` when the card is shown or patched.
 */
function checkTableLiterals(out, propAt, ctx) {
  if (!Array.isArray(out.rows) || !Array.isArray(out.columns)) {
    return true;
  }
  const rows = checkTableRows(out.rows, out.columns, propAt("rows"), ctx, true);
  if (rows === undefined) {
    return false;
  }
  out.rows = rows;
  return true;
}

const CHART_MULTI_SERIES_HINT = 'give 2 to 4 series names (groupedBar) or 2 to 5 (stackedBar), such as ["Q1", "Q2"]';
const CHART_MULTI_POINT_HINT = "groupedBar and stackedBar take values: [n1, n2, ...] matching series";
const CHART_SPARKLINE_HINT = 'a sparkline draws one compact trend; use kind: "line" for comparisons or highlights';

/** Validate a Chart's `series` list for a given kind (line: 2, groupedBar: 2..4, stackedBar: 2..5). */
function checkChartSeries(value, kind, at, ctx) {
  if (!Array.isArray(value)) {
    ctx.fail(at, "expected an array of strings", kind === "line" ? CHART_SERIES_HINT : CHART_MULTI_SERIES_HINT);
    return undefined;
  }
  const max = CHART_MAX_SERIES[kind] ?? CHART_MAX_SERIES.stackedBar;
  if (kind === "line") {
    if (value.length > max) {
      ctx.fail(at, `at most ${max} items`, CHART_SERIES_HINT);
      return undefined;
    }
    if (value.length !== max) {
      ctx.fail(at, "series is the two lines' names, each its own", CHART_SERIES_HINT);
      return undefined;
    }
  } else {
    if (value.length === 1) {
      ctx.fail(at, "at least 2 series required", 'one series is a bar chart: use kind: "bar"');
      return undefined;
    }
    if (value.length < 2) {
      ctx.fail(at, "series needs at least 2 names", CHART_MULTI_SERIES_HINT);
      return undefined;
    }
    if (value.length > max) {
      ctx.fail(at, `at most ${max} series on a ${kind} chart (got ${value.length})`, LIST_CAP_HINTS["Chart.series"]);
      return undefined;
    }
  }
  const seen = new Set();
  for (const [i, name] of value.entries()) {
    if (!checkString(name, at + pointer(i), CHART_SERIES_MAX_CHARS, ctx)) {
      return undefined;
    }
    const trimmed = chartText(name);
    if (!trimmed) {
      ctx.fail(
        kind === "line" ? at : at + pointer(i),
        kind === "line" ? "series is the two lines' names, each its own" : "a series name cannot be empty",
        kind === "line" ? CHART_SERIES_HINT : CHART_MULTI_SERIES_HINT,
      );
      return undefined;
    }
    if (seen.has(trimmed)) {
      ctx.fail(
        kind === "line" ? at : at + pointer(i),
        kind === "line" ? "series is the two lines' names, each its own" : `duplicate series name "${trimmed}"`,
        kind === "line" ? CHART_SERIES_HINT : CHART_MULTI_SERIES_HINT,
      );
      return undefined;
    }
    seen.add(trimmed);
  }
  return [...value];
}

/** Validate multi-series category points (`[{ label, values }]`) on `groupedBar` or `stackedBar`. */
function checkMultiSeriesPoints(points, kind, seriesLen, at, ctx, written, refuse) {
  const cap = CHART_MAX_POINTS[kind];
  if (points.length > cap) {
    refuse(cap);
    return undefined;
  }
  const maxSeries = CHART_MAX_SERIES[kind];
  const out = [];
  const labels = new Map();
  for (const [i, point] of points.entries()) {
    const pointAt = at + pointer(i);
    if (!isPlainObject(point)) {
      ctx.fail(pointAt, "a category point is { label, values }", CHART_MULTI_POINT_HINT);
      return undefined;
    }
    if (written) {
      for (const key of Object.keys(point)) {
        if (PROTOTYPE_KEYS.has(key) || (key !== "label" && key !== "values")) {
          const hint =
            key === "value"
              ? CHART_MULTI_POINT_HINT
              : nearest(key, ["label", "values"])
                ? `did you mean ${nearest(key, ["label", "values"])}?`
                : CHART_MULTI_POINT_HINT;
          ctx.fail(pointAt + pointer(key), `a point has no ${key}`, hint);
          return undefined;
        }
        if (isBinding(point[key]) || isCall(point[key])) {
          ctx.fail(
            pointAt + pointer(key),
            "a point takes a literal here",
            'bind the whole points instead: "points": { "path": "/points" }, with the records in the data',
          );
          return undefined;
        }
      }
    }
    const label = typeof point.label === "number" && Number.isFinite(point.label) ? String(point.label) : point.label;
    if (typeof label !== "string" || !label.trim()) {
      ctx.fail(pointAt + pointer("label"), "a point needs a label", 'a category, such as "Q1" or "Direct"');
      return undefined;
    }
    if (!checkString(label, pointAt + pointer("label"), CHART_LABEL_MAX_CHARS, ctx)) {
      ctx.errors[ctx.errors.length - 1].hint ??= "a short label by its bar; the longer name goes in the caption";
      return undefined;
    }
    const normLabel = chartText(label);
    if (labels.has(normLabel)) {
      ctx.fail(
        pointAt + pointer("label"),
        `two categories are labelled ${normLabel} (also point ${labels.get(normLabel)})`,
        "give each category a label of its own",
      );
      return undefined;
    }
    labels.set(normLabel, i);
    const valuesAt = pointAt + pointer("values");
    if (!Array.isArray(point.values)) {
      ctx.fail(valuesAt, "a category point needs a values array", CHART_MULTI_POINT_HINT);
      return undefined;
    }
    if (seriesLen !== null && point.values.length !== seriesLen) {
      ctx.fail(
        valuesAt,
        `values has ${point.values.length} items, but series has ${seriesLen}`,
        CHART_MULTI_POINT_HINT,
      );
      return undefined;
    }
    if (point.values.length < 2 || point.values.length > maxSeries) {
      ctx.fail(
        valuesAt,
        `between 2 and ${maxSeries} values per category on ${kind} (got ${point.values.length})`,
        CHART_MULTI_POINT_HINT,
      );
      return undefined;
    }
    let hasFinite = false;
    let sum = 0;
    const values = [];
    for (const [j, entry] of point.values.entries()) {
      const entryAt = valuesAt + pointer(j);
      if (kind === "stackedBar") {
        if (entry === null) {
          ctx.fail(entryAt, "stackedBar values cannot be null", "use 0 when a share is absent on stackedBar");
          return undefined;
        }
        if (typeof entry !== "number" || !Number.isFinite(entry)) {
          ctx.fail(entryAt, "each value on stackedBar must be a non-negative number", CHART_MULTI_POINT_HINT);
          return undefined;
        }
        if (entry < 0) {
          ctx.fail(
            entryAt,
            "100% stacked bars cannot hold negative values",
            "100% stacked bars show shares of a whole and cannot hold negative numbers; use groupedBar instead",
          );
          return undefined;
        }
        sum += entry;
        hasFinite = true;
        values.push(entry);
      } else {
        if (entry === null) {
          values.push(null);
          continue;
        }
        if (typeof entry !== "number" || !Number.isFinite(entry)) {
          ctx.fail(entryAt, "each value on groupedBar must be a finite number or null", CHART_MULTI_POINT_HINT);
          return undefined;
        }
        hasFinite = true;
        values.push(entry);
      }
    }
    if (!hasFinite) {
      ctx.fail(valuesAt, "a groupedBar category needs at least one numeric value", CHART_MULTI_POINT_HINT);
      return undefined;
    }
    if (kind === "stackedBar" && sum <= 0) {
      ctx.fail(
        valuesAt,
        "a stacked bar category needs at least one positive value",
        "a stacked bar category needs at least one positive value",
      );
      return undefined;
    }
    out.push({ label, values });
  }
  return out;
}

/** Validate sparkline points: either plain finite `number[]` or `[{ label, value }]`, up to `CHART_MAX_POINTS.sparkline`. */
function checkSparklinePoints(points, at, ctx, written, refuse) {
  const cap = CHART_MAX_POINTS.sparkline;
  if (points.length > cap) {
    refuse(cap);
    return undefined;
  }
  if (points.length === 0) {
    return [];
  }
  if (typeof points[0] === "number") {
    const out = [];
    for (const [i, value] of points.entries()) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        ctx.fail(
          at + pointer(i),
          "a sparkline point is a finite number",
          "send plain numbers like [9800, 10400, 12480] or { label, value } records",
        );
        return undefined;
      }
      out.push(value);
    }
    return out;
  }
  if (isPlainObject(points[0])) {
    const out = [];
    for (const [i, point] of points.entries()) {
      const checked = checkChartPoint(point, at + pointer(i), ctx, written, "points");
      if (checked === undefined) {
        return undefined;
      }
      out.push(checked);
    }
    return out;
  }
  ctx.fail(
    at + pointer(0),
    "a sparkline point is a finite number or { label, value }",
    "send plain numbers like [9800, 10400, 12480] or { label, value } records",
  );
  return undefined;
}

/**
 * A Chart's literals (DECISIONS 92; D-1204): checks all five kinds (`bar`, `line`, `groupedBar`, `stackedBar`,
 * `sparkline`), including written points against kind caps, highlight matching, multi-series `series`/`values`,
 * `compare` restrictions, and `tone` restrictions. Runs even when a prop failed its own check so one refusal names
 * every fault at once.
 */
function checkChartLiterals(out, propAt, ctx, given) {
  if (!CHART_KINDS.includes(out.kind)) {
    // No kind: the required check below says so, and the points wait for it.
    return true;
  }
  let ok = true;

  if (out.kind === "sparkline") {
    if (given("compare")) {
      ctx.fail(propAt("compare"), "a sparkline does not take compare", CHART_SPARKLINE_HINT);
      ok = false;
    }
    if (given("series")) {
      ctx.fail(propAt("series"), "a sparkline does not take series", CHART_SPARKLINE_HINT);
      ok = false;
    }
    if (given("highlight")) {
      ctx.fail(propAt("highlight"), "a sparkline does not take highlight", CHART_SPARKLINE_HINT);
      ok = false;
    }
    if (Array.isArray(out.points)) {
      const points = checkSparklinePoints(out.points, propAt("points"), ctx, true, (cap) =>
        ctx.fail(
          propAt("points"),
          `at most ${cap} points on a sparkline chart (got ${out.points.length})`,
          listCapHint("Chart", "points", out),
        ),
      );
      if (points === undefined) {
        ok = false;
      } else {
        out.points = points;
      }
    }
    return ok;
  }

  if (out.kind === "groupedBar" || out.kind === "stackedBar") {
    if (given("compare")) {
      ctx.fail(
        propAt("compare"),
        `${out.kind} does not take compare`,
        "put each series in points[].values with series naming them",
      );
      ok = false;
    }
    if (given("tone")) {
      ctx.fail(
        propAt("tone"),
        `tone is not used on ${out.kind}`,
        "groupedBar and stackedBar assign colours per series from the series palette; leave tone out",
      );
      ok = false;
    }
    let seriesLen = null;
    if (!given("series")) {
      ctx.fail(propAt("series"), `${out.kind} needs series names for the legend`, CHART_MULTI_SERIES_HINT);
      ok = false;
    } else if (Array.isArray(out.series)) {
      const checkedSeries = checkChartSeries(out.series, out.kind, propAt("series"), ctx);
      if (checkedSeries === undefined) {
        ok = false;
      } else {
        out.series = checkedSeries;
        seriesLen = checkedSeries.length;
      }
    }
    if (Array.isArray(out.points)) {
      const points = checkMultiSeriesPoints(out.points, out.kind, seriesLen, propAt("points"), ctx, true, (cap) =>
        ctx.fail(
          propAt("points"),
          `at most ${cap} points on a ${out.kind} chart (got ${out.points.length})`,
          listCapHint("Chart", "points", out),
        ),
      );
      if (points === undefined) {
        ok = false;
      } else {
        out.points = points;
        const marked = chartText(out.highlight);
        if (typeof out.highlight === "string" && marked && !points.some((point) => chartText(point.label) === marked)) {
          const hint = nearest(
            marked,
            points.map((point) => point.label),
          );
          ctx.fail(
            propAt("highlight"),
            `no point is labelled ${marked}`,
            hint ? `did you mean ${hint}?` : "the label of the point to mark, as written in points",
          );
          ok = false;
        }
      }
    }
    return ok;
  }

  // Existing `bar` and `line` kinds (100% backward-compatible).
  let points;
  if (Array.isArray(out.points)) {
    points = checkChartPoints(out.points, out.kind, propAt("points"), ctx, true, (cap) =>
      ctx.fail(
        propAt("points"),
        `at most ${cap} points on a ${out.kind} chart (got ${out.points.length})`,
        listCapHint("Chart", "points", out),
      ),
    );
    if (points === undefined) {
      ok = false;
    } else {
      out.points = points;
      const marked = chartText(out.highlight);
      if (typeof out.highlight === "string" && marked && !points.some((point) => point.label === marked)) {
        const hint = nearest(
          marked,
          points.map((point) => point.label),
        );
        ctx.fail(
          propAt("highlight"),
          `no point is labelled ${marked}`,
          hint ? `did you mean ${hint}?` : "the label of the point to mark, as written in points",
        );
        ok = false;
      }
    }
  }
  if (given("compare") && out.kind !== "line") {
    ctx.fail(
      propAt("compare"),
      "only a line chart draws a second series",
      "two sets of figures by category are a Table with a column each; over ordered points (months, sessions) they are a line",
    );
    return false;
  }
  if (given("compare") && !given("series")) {
    ctx.fail(propAt("series"), "a second line needs series, the two lines' names for the legend", CHART_SERIES_HINT);
    ok = false;
  }
  if (!given("compare") && given("series")) {
    ctx.fail(
      propAt("series"),
      "series names two lines, and there is no compare",
      "give the second line's points in compare, or leave series out",
    );
    ok = false;
  }
  if (out.kind === "line" && Array.isArray(out.series)) {
    const checkedSeries = checkChartSeries(out.series, "line", propAt("series"), ctx);
    if (checkedSeries === undefined) {
      ok = false;
    } else {
      out.series = checkedSeries;
    }
  }
  if (Array.isArray(out.compare)) {
    const compare = checkChartPoints(
      out.compare,
      "line",
      propAt("compare"),
      ctx,
      true,
      (cap) =>
        ctx.fail(
          propAt("compare"),
          `at most ${cap} points on a line chart (got ${out.compare.length})`,
          listCapHint("Chart", "compare", out),
        ),
      "compare",
    );
    if (
      compare === undefined ||
      (points !== undefined && !alignChartCompare(points, compare, propAt("compare"), ctx))
    ) {
      return false;
    }
    out.compare = compare;
  }
  return ok;
}

// ── OrgChart, Flow, Timeline, Meter literal & shared validators (T-1204) ───

const ORG_CHART_NODE_KEYS = Object.freeze(["title", "subtitle", "note", "badge", "tone", "children"]);
const ORG_CHART_EXAMPLE = '{ "title": "CEO", "subtitle": "Executive", "children": [{ "title": "Engineering" }] }';

/**
 * Validate one OrgChart node recursively, written or bound: strict key allow-list (`title`, `subtitle`, `note`,
 * `badge`, `tone`, `children`), max depth 4, max 30 total nodes, max 12 direct children per parent, badge <= 24 chars.
 */
function checkOrgChartNode(node, at, ctx, written, depth, state) {
  if (!isPlainObject(node)) {
    ctx.fail(at, "an OrgChart node is { title, subtitle?, note?, badge?, tone?, children? }", ORG_CHART_EXAMPLE);
    return undefined;
  }
  for (const key of Object.keys(node)) {
    if (PROTOTYPE_KEYS.has(key) || !ORG_CHART_NODE_KEYS.includes(key)) {
      const hint = PROTOTYPE_KEYS.has(key) ? undefined : nearest(key, ORG_CHART_NODE_KEYS);
      ctx.fail(
        at + pointer(key),
        `an OrgChart node has no ${key}`,
        hint ? `did you mean ${hint}?` : `allowed keys: ${ORG_CHART_NODE_KEYS.join(", ")}`,
      );
      return undefined;
    }
    if (written && (isBinding(node[key]) || isCall(node[key]))) {
      ctx.fail(
        at + pointer(key),
        "an OrgChart node takes literal fields here",
        'bind the whole root instead: "root": { "path": "/org" }',
      );
      return undefined;
    }
  }
  if (typeof node.title !== "string" || !node.title.trim()) {
    ctx.fail(at + pointer("title"), "an OrgChart node needs a non-empty title", ORG_CHART_EXAMPLE);
    return undefined;
  }
  if (!checkString(node.title, at + pointer("title"), LIMITS.maxLabelChars, ctx)) {
    ctx.errors[ctx.errors.length - 1].hint ??=
      "Shorten the label; put long explanations in a Text block beneath the chart.";
    return undefined;
  }
  const out = { title: node.title };
  for (const field of ["subtitle", "note"]) {
    if (node[field] !== undefined) {
      if (!checkString(node[field], at + pointer(field), LIMITS.maxLabelChars, ctx)) {
        ctx.errors[ctx.errors.length - 1].hint ??=
          "Shorten the label; put long explanations in a Text block beneath the chart.";
        return undefined;
      }
      out[field] = node[field];
    }
  }
  if (node.badge !== undefined) {
    if (!checkString(node.badge, at + pointer("badge"), ORG_CHART_BADGE_MAX_CHARS, ctx)) {
      ctx.errors[ctx.errors.length - 1].hint ??= 'Keep badges to a word or short count ("Lead", "24").';
      return undefined;
    }
    out.badge = node.badge;
  }
  if (node.tone !== undefined) {
    if (!TONES.includes(node.tone)) {
      const hint = typeof node.tone === "string" ? nearest(node.tone, TONES) : null;
      ctx.fail(
        at + pointer("tone"),
        `tone must be one of ${TONES.join(", ")}`,
        hint ? `did you mean ${hint}?` : undefined,
      );
      return undefined;
    }
    out.tone = node.tone;
  }
  state.count += 1;
  if (state.count > ORG_CHART_MAX_NODES) {
    ctx.fail(
      state.rootAt,
      `at most ${ORG_CHART_MAX_NODES} nodes in an OrgChart`,
      'Summarise lower levels (e.g. a team node with "6 engineers") or split by group.',
    );
    return undefined;
  }
  if (node.children !== undefined) {
    const childrenAt = at + pointer("children");
    if (!Array.isArray(node.children)) {
      ctx.fail(childrenAt, "children must be an array of OrgChart nodes", ORG_CHART_EXAMPLE);
      return undefined;
    }
    if (node.children.length > ORG_CHART_MAX_CHILDREN) {
      ctx.fail(
        childrenAt,
        `at most ${ORG_CHART_MAX_CHILDREN} direct children per node (got ${node.children.length})`,
        "Group children under intermediate nodes or use sections / Table.",
      );
      return undefined;
    }
    if (node.children.length > 0 && depth >= ORG_CHART_MAX_DEPTH) {
      ctx.fail(
        childrenAt,
        `OrgChart nests at most ${ORG_CHART_MAX_DEPTH} levels deep`,
        "Split deeper trees into one OrgChart per division or use sections / Tabs.",
      );
      return undefined;
    }
    const children = [];
    for (const [i, child] of node.children.entries()) {
      const checked = checkOrgChartNode(child, childrenAt + pointer(i), ctx, written, depth + 1, state);
      if (checked === undefined) {
        return undefined;
      }
      children.push(checked);
    }
    out.children = children;
  }
  return out;
}

function checkOrgChartLiterals(out, propAt, ctx) {
  if (!isPlainObject(out.root) || isBinding(out.root)) {
    return true;
  }
  const checked = checkOrgChartNode(out.root, propAt("root"), ctx, true, 1, { count: 0, rootAt: propAt("root") });
  if (checked === undefined) {
    return false;
  }
  out.root = checked;
  return true;
}

const FLOW_NODES_EXAMPLE = '[{ "id": "draft", "label": "Draft" }, { "id": "review", "label": "Review" }]';
const FLOW_EDGES_EXAMPLE = '[{ "from": "draft", "to": "review", "label": "Submit" }]';
const FLOW_NODE_KEYS = Object.freeze(["id", "label", "sublabel", "tone", "status", "icon"]);
const FLOW_EDGE_KEYS = Object.freeze(["from", "to", "label", "tone", "style"]);

function checkFlowNodes(nodes, at, ctx, written, refuse) {
  if (nodes.length > FLOW_MAX_NODES) {
    refuse(FLOW_MAX_NODES);
    return undefined;
  }
  const out = [];
  const seen = new Map();
  for (const [i, node] of nodes.entries()) {
    const nodeAt = at + pointer(i);
    if (!isPlainObject(node)) {
      ctx.fail(nodeAt, "a Flow node is { id, label, sublabel?, tone?, status?, icon? }", FLOW_NODES_EXAMPLE);
      return undefined;
    }
    for (const key of Object.keys(node)) {
      if (PROTOTYPE_KEYS.has(key)) {
        ctx.fail(nodeAt + pointer(key), `a Flow node has no ${key}`);
        return undefined;
      }
      if (written) {
        if (!FLOW_NODE_KEYS.includes(key)) {
          const hint = nearest(key, FLOW_NODE_KEYS);
          ctx.fail(
            nodeAt + pointer(key),
            `a Flow node has no ${key}`,
            hint ? `did you mean ${hint}?` : `one of ${FLOW_NODE_KEYS.join(", ")}`,
          );
          return undefined;
        }
        if (isBinding(node[key]) || isCall(node[key])) {
          ctx.fail(
            nodeAt + pointer(key),
            "a Flow node takes literal fields here",
            'bind the whole nodes list instead: "nodes": { "path": "/nodes" }',
          );
          return undefined;
        }
      }
    }
    if (typeof node.id !== "string" || !FLOW_NODE_ID_PATTERN.test(node.id) || PROTOTYPE_KEYS.has(node.id)) {
      ctx.fail(
        nodeAt + pointer("id"),
        "a Flow node id must match /^[A-Za-z0-9_-]{1,32}$/",
        'use a short identifier such as "draft" or "step_1"',
      );
      return undefined;
    }
    if (seen.has(node.id)) {
      ctx.fail(
        nodeAt + pointer("id"),
        `duplicate node id "${node.id}" (also node ${seen.get(node.id)})`,
        "give each node a unique id",
      );
      return undefined;
    }
    seen.set(node.id, i);
    if (typeof node.label !== "string" || !node.label.trim()) {
      ctx.fail(nodeAt + pointer("label"), "a Flow node needs a non-empty label", FLOW_NODES_EXAMPLE);
      return undefined;
    }
    if (!checkString(node.label, nodeAt + pointer("label"), FLOW_NODE_LABEL_MAX_CHARS, ctx)) {
      return undefined;
    }
    const clean = { id: node.id, label: node.label };
    if (node.sublabel !== undefined) {
      if (!checkString(node.sublabel, nodeAt + pointer("sublabel"), FLOW_NODE_SUBLABEL_MAX_CHARS, ctx)) {
        return undefined;
      }
      clean.sublabel = node.sublabel;
    }
    if (node.tone !== undefined) {
      if (!TONES.includes(node.tone)) {
        const hint = typeof node.tone === "string" ? nearest(node.tone, TONES) : null;
        ctx.fail(
          nodeAt + pointer("tone"),
          `tone must be one of ${TONES.join(", ")}`,
          hint ? `did you mean ${hint}?` : undefined,
        );
        return undefined;
      }
      clean.tone = node.tone;
    }
    if (node.status !== undefined) {
      if (!FLOW_NODE_STATUSES.includes(node.status)) {
        const hint = typeof node.status === "string" ? nearest(node.status, FLOW_NODE_STATUSES) : null;
        ctx.fail(
          nodeAt + pointer("status"),
          `status must be one of ${FLOW_NODE_STATUSES.join(", ")}`,
          hint ? `did you mean ${hint}?` : undefined,
        );
        return undefined;
      }
      clean.status = node.status;
    }
    if (node.icon !== undefined) {
      if (typeof node.icon !== "string" || !ICONS.includes(node.icon)) {
        const reserved = typeof node.icon === "string" && RESERVED_ICONS.includes(node.icon);
        const hint = reserved ? "that icon is reserved for Arc's own chrome; pick another" : iconHint(node.icon);
        ctx.fail(
          nodeAt + pointer("icon"),
          reserved ? `icon "${node.icon}" is reserved` : `unknown icon "${String(node.icon)}"`,
          reserved ? hint : hint ? `did you mean ${hint}?` : "one of the catalogue icons",
        );
        return undefined;
      }
      clean.icon = node.icon;
    }
    out.push(written ? clean : node);
  }
  return out;
}

function checkFlowEdges(edges, nodeIds, at, ctx, written, refuse) {
  if (edges.length > FLOW_MAX_EDGES) {
    refuse(FLOW_MAX_EDGES);
    return undefined;
  }
  const idList = nodeIds ? [...nodeIds] : [];
  const seen = new Set();
  const out = [];
  for (const [i, edge] of edges.entries()) {
    const edgeAt = at + pointer(i);
    if (!isPlainObject(edge)) {
      ctx.fail(edgeAt, "a Flow edge is { from, to, label?, tone?, style? }", FLOW_EDGES_EXAMPLE);
      return undefined;
    }
    for (const key of Object.keys(edge)) {
      if (PROTOTYPE_KEYS.has(key)) {
        ctx.fail(edgeAt + pointer(key), `a Flow edge has no ${key}`);
        return undefined;
      }
      if (written) {
        if (!FLOW_EDGE_KEYS.includes(key)) {
          const hint = nearest(key, FLOW_EDGE_KEYS);
          ctx.fail(
            edgeAt + pointer(key),
            `a Flow edge has no ${key}`,
            hint ? `did you mean ${hint}?` : `one of ${FLOW_EDGE_KEYS.join(", ")}`,
          );
          return undefined;
        }
        if (isBinding(edge[key]) || isCall(edge[key])) {
          ctx.fail(
            edgeAt + pointer(key),
            "a Flow edge takes literal fields here",
            'bind the whole edges list instead: "edges": { "path": "/edges" }',
          );
          return undefined;
        }
      }
    }
    if (typeof edge.from !== "string" || !edge.from) {
      ctx.fail(edgeAt + pointer("from"), "a Flow edge needs from naming a node id", FLOW_EDGES_EXAMPLE);
      return undefined;
    }
    if (typeof edge.to !== "string" || !edge.to) {
      ctx.fail(edgeAt + pointer("to"), "a Flow edge needs to naming a node id", FLOW_EDGES_EXAMPLE);
      return undefined;
    }
    if (nodeIds && !nodeIds.has(edge.from)) {
      const guess = nearest(edge.from, idList);
      ctx.fail(
        edgeAt + pointer("from"),
        `no node has id "${edge.from}"`,
        guess ? `did you mean "${guess}"?` : `declared node ids: ${idList.join(", ") || "none"}`,
      );
      return undefined;
    }
    if (nodeIds && !nodeIds.has(edge.to)) {
      const guess = nearest(edge.to, idList);
      ctx.fail(
        edgeAt + pointer("to"),
        `no node has id "${edge.to}"`,
        guess ? `did you mean "${guess}"?` : `declared node ids: ${idList.join(", ") || "none"}`,
      );
      return undefined;
    }
    if (edge.from === edge.to) {
      ctx.fail(edgeAt + pointer("to"), "a step cannot arrow to itself", "connect to a different stage id");
      return undefined;
    }
    const clean = { from: edge.from, to: edge.to };
    if (edge.label !== undefined) {
      if (!checkString(edge.label, edgeAt + pointer("label"), FLOW_EDGE_LABEL_MAX_CHARS, ctx)) {
        return undefined;
      }
      clean.label = edge.label;
    }
    if (edge.tone !== undefined) {
      if (!TONES.includes(edge.tone)) {
        const hint = typeof edge.tone === "string" ? nearest(edge.tone, TONES) : null;
        ctx.fail(
          edgeAt + pointer("tone"),
          `tone must be one of ${TONES.join(", ")}`,
          hint ? `did you mean ${hint}?` : undefined,
        );
        return undefined;
      }
      clean.tone = edge.tone;
    }
    if (edge.style !== undefined) {
      if (!FLOW_EDGE_STYLES.includes(edge.style)) {
        const hint = typeof edge.style === "string" ? nearest(edge.style, FLOW_EDGE_STYLES) : null;
        ctx.fail(
          edgeAt + pointer("style"),
          `style must be one of ${FLOW_EDGE_STYLES.join(", ")}`,
          hint ? `did you mean ${hint}?` : undefined,
        );
        return undefined;
      }
      clean.style = edge.style;
    }
    const normLabel = cleanLine(edge.label);
    const dedupeKey = `${edge.from}\u0000${edge.to}\u0000${normLabel}`;
    if (seen.has(dedupeKey)) {
      ctx.fail(
        edgeAt,
        `duplicate edge from "${edge.from}" to "${edge.to}"`,
        "give each transition a distinct target or label",
      );
      return undefined;
    }
    seen.add(dedupeKey);
    out.push(written ? clean : edge);
  }
  return out;
}

function checkFlowLiterals(out, propAt, ctx) {
  let ok = true;
  let nodeIds = null;
  if (Array.isArray(out.nodes)) {
    const checked = checkFlowNodes(out.nodes, propAt("nodes"), ctx, true, (cap) =>
      ctx.fail(
        propAt("nodes"),
        `at most ${cap} nodes in a Flow (got ${out.nodes.length})`,
        LIST_CAP_HINTS["Flow.nodes"],
      ),
    );
    if (checked === undefined) {
      ok = false;
    } else {
      out.nodes = checked;
      nodeIds = new Set(checked.map((node) => node.id));
    }
  }
  if (Array.isArray(out.edges)) {
    const checked = checkFlowEdges(out.edges, nodeIds, propAt("edges"), ctx, true, (cap) =>
      ctx.fail(
        propAt("edges"),
        `at most ${cap} edges in a Flow (got ${out.edges.length})`,
        LIST_CAP_HINTS["Flow.edges"],
      ),
    );
    if (checked === undefined) {
      ok = false;
    } else {
      out.edges = checked;
    }
  }
  return ok;
}

const TIMELINE_ROWS_EXAMPLE = '[{ "label": "Design", "start": "2026-12-04", "end": "2026-12-08", "progress": 0.5 }]';
const TIMELINE_MILESTONES_EXAMPLE = '[{ "label": "Launch", "at": "2026-12-16", "tone": "success" }]';
const TIMELINE_COORD_HINT = 'use ISO date "2026-12-11" or numeric offsets with unit';
const TIMELINE_MIX_HINT =
  "use either ISO dates (YYYY-MM-DD) or non-negative numbers with unit across the whole Timeline";
const TIMELINE_PROGRESS_HINT = "a share from 0 to 1, such as 0.6 for 60% done; 60 is 0.6";
const TIMELINE_ROW_KEYS = Object.freeze([
  "label",
  "sublabel",
  "group",
  "start",
  "end",
  "progress",
  "tone",
  "milestone",
]);
const TIMELINE_MILESTONE_KEYS = Object.freeze(["label", "at", "tone"]);

function checkTimelineCoord(value, at, ctx, state, allowNumericString = false) {
  const parsed = parseTimelineCoord(value, allowNumericString);
  if (!parsed) {
    ctx.fail(at, "invalid Timeline date or offset", TIMELINE_COORD_HINT);
    return null;
  }
  if (state.mode !== null && parsed.mode !== state.mode) {
    ctx.fail(at, "Timeline cannot mix ISO dates and numeric offsets", TIMELINE_MIX_HINT);
    return null;
  }
  state.mode = parsed.mode;
  return parsed;
}

function checkTimelineRows(rows, at, ctx, written, state, refuse) {
  if (rows.length > TIMELINE_MAX_ROWS) {
    refuse(TIMELINE_MAX_ROWS);
    return undefined;
  }
  const out = [];
  for (const [i, row] of rows.entries()) {
    const rowAt = at + pointer(i);
    if (!isPlainObject(row)) {
      ctx.fail(rowAt, "a Timeline row is { label, start, end?, progress?, tone?, milestone? }", TIMELINE_ROWS_EXAMPLE);
      return undefined;
    }
    for (const key of Object.keys(row)) {
      if (PROTOTYPE_KEYS.has(key)) {
        ctx.fail(rowAt + pointer(key), `a Timeline row has no ${key}`);
        return undefined;
      }
      if (written) {
        if (!TIMELINE_ROW_KEYS.includes(key)) {
          const hint = nearest(key, TIMELINE_ROW_KEYS);
          ctx.fail(
            rowAt + pointer(key),
            `a Timeline row has no ${key}`,
            hint ? `did you mean ${hint}?` : `one of ${TIMELINE_ROW_KEYS.join(", ")}`,
          );
          return undefined;
        }
        if (isBinding(row[key]) || isCall(row[key])) {
          ctx.fail(
            rowAt + pointer(key),
            "a Timeline row takes literal fields here",
            'bind the whole rows list instead: "rows": { "path": "/rows" }',
          );
          return undefined;
        }
      }
    }
    if (typeof row.label !== "string" || !row.label.trim()) {
      ctx.fail(rowAt + pointer("label"), "a Timeline row needs a non-empty label", TIMELINE_ROWS_EXAMPLE);
      return undefined;
    }
    if (!checkString(row.label, rowAt + pointer("label"), TIMELINE_LABEL_MAX_CHARS, ctx)) {
      return undefined;
    }
    const clean = { label: row.label };
    if (row.sublabel !== undefined) {
      if (!checkString(row.sublabel, rowAt + pointer("sublabel"), TIMELINE_SUBLABEL_MAX_CHARS, ctx)) {
        return undefined;
      }
      clean.sublabel = row.sublabel;
    }
    if (row.group !== undefined) {
      if (!checkString(row.group, rowAt + pointer("group"), TIMELINE_GROUP_MAX_CHARS, ctx)) {
        return undefined;
      }
      clean.group = row.group;
    }
    if (row.milestone !== undefined) {
      if (typeof row.milestone !== "boolean") {
        ctx.fail(rowAt + pointer("milestone"), "milestone must be true or false");
        return undefined;
      }
      clean.milestone = row.milestone;
    }
    const isMilestone = row.milestone === true;
    const start = checkTimelineCoord(row.start, rowAt + pointer("start"), ctx, state, false);
    if (!start) {
      return undefined;
    }
    clean.start = row.start;
    if (row.end === undefined) {
      if (!isMilestone) {
        ctx.fail(
          rowAt + pointer("end"),
          "a Timeline bar row needs end (or set milestone: true)",
          TIMELINE_ROWS_EXAMPLE,
        );
        return undefined;
      }
    } else {
      const end = checkTimelineCoord(row.end, rowAt + pointer("end"), ctx, state, false);
      if (!end) {
        return undefined;
      }
      if (isMilestone) {
        if (end.value !== start.value) {
          ctx.fail(rowAt + pointer("end"), "a milestone row's end, if given, must equal start");
          return undefined;
        }
      } else if (end.value < start.value) {
        ctx.fail(rowAt + pointer("end"), "end must be on or after start");
        return undefined;
      }
      clean.end = row.end;
    }
    if (row.progress !== undefined) {
      if (typeof row.progress !== "number" || !Number.isFinite(row.progress) || row.progress < 0 || row.progress > 1) {
        ctx.fail(
          rowAt + pointer("progress"),
          `progress is a share from 0 to 1 (got ${String(row.progress)})`,
          TIMELINE_PROGRESS_HINT,
        );
        return undefined;
      }
      clean.progress = row.progress;
    }
    if (row.tone !== undefined) {
      if (!TONES.includes(row.tone)) {
        const hint = typeof row.tone === "string" ? nearest(row.tone, TONES) : null;
        ctx.fail(
          rowAt + pointer("tone"),
          `tone must be one of ${TONES.join(", ")}`,
          hint ? `did you mean ${hint}?` : undefined,
        );
        return undefined;
      }
      clean.tone = row.tone;
    }
    out.push(written ? clean : row);
  }
  return out;
}

function checkTimelineMilestones(milestones, at, ctx, written, state, refuse) {
  if (milestones.length > TIMELINE_MAX_MILESTONES) {
    refuse(TIMELINE_MAX_MILESTONES);
    return undefined;
  }
  const out = [];
  for (const [i, ms] of milestones.entries()) {
    const msAt = at + pointer(i);
    if (!isPlainObject(ms)) {
      ctx.fail(msAt, "a Timeline milestone is { label, at, tone? }", TIMELINE_MILESTONES_EXAMPLE);
      return undefined;
    }
    for (const key of Object.keys(ms)) {
      if (PROTOTYPE_KEYS.has(key)) {
        ctx.fail(msAt + pointer(key), `a Timeline milestone has no ${key}`);
        return undefined;
      }
      if (written) {
        if (!TIMELINE_MILESTONE_KEYS.includes(key)) {
          const hint = nearest(key, TIMELINE_MILESTONE_KEYS);
          ctx.fail(
            msAt + pointer(key),
            `a Timeline milestone has no ${key}`,
            hint ? `did you mean ${hint}?` : `one of ${TIMELINE_MILESTONE_KEYS.join(", ")}`,
          );
          return undefined;
        }
        if (isBinding(ms[key]) || isCall(ms[key])) {
          ctx.fail(
            msAt + pointer(key),
            "a Timeline milestone takes literal fields here",
            'bind the whole milestones list instead: "milestones": { "path": "/milestones" }',
          );
          return undefined;
        }
      }
    }
    if (typeof ms.label !== "string" || !ms.label.trim()) {
      ctx.fail(msAt + pointer("label"), "a Timeline milestone needs a non-empty label", TIMELINE_MILESTONES_EXAMPLE);
      return undefined;
    }
    if (!checkString(ms.label, msAt + pointer("label"), TIMELINE_MILESTONE_LABEL_MAX_CHARS, ctx)) {
      return undefined;
    }
    const atCoord = checkTimelineCoord(ms.at, msAt + pointer("at"), ctx, state, false);
    if (!atCoord) {
      return undefined;
    }
    const clean = { label: ms.label, at: ms.at };
    if (ms.tone !== undefined) {
      if (!TONES.includes(ms.tone)) {
        const hint = typeof ms.tone === "string" ? nearest(ms.tone, TONES) : null;
        ctx.fail(
          msAt + pointer("tone"),
          `tone must be one of ${TONES.join(", ")}`,
          hint ? `did you mean ${hint}?` : undefined,
        );
        return undefined;
      }
      clean.tone = ms.tone;
    }
    out.push(written ? clean : ms);
  }
  return out;
}

function checkTimelineLiterals(out, propAt, ctx) {
  const state = { mode: null };
  let ok = true;
  if (Array.isArray(out.rows)) {
    const checked = checkTimelineRows(out.rows, propAt("rows"), ctx, true, state, (cap) =>
      ctx.fail(
        propAt("rows"),
        `at most ${cap} rows in a Timeline (got ${out.rows.length})`,
        LIST_CAP_HINTS["Timeline.rows"],
      ),
    );
    if (checked === undefined) {
      ok = false;
    } else {
      out.rows = checked;
    }
  }
  if (Array.isArray(out.milestones)) {
    const checked = checkTimelineMilestones(out.milestones, propAt("milestones"), ctx, true, state, (cap) =>
      ctx.fail(
        propAt("milestones"),
        `at most ${cap} milestones in a Timeline (got ${out.milestones.length})`,
        LIST_CAP_HINTS["Timeline.milestones"],
      ),
    );
    if (checked === undefined) {
      ok = false;
    } else {
      out.milestones = checked;
    }
  }
  if (typeof out.today === "string") {
    if (!checkTimelineCoord(out.today, propAt("today"), ctx, state, true)) {
      ok = false;
    }
  }
  return ok;
}

function checkMeterLiterals(out, propAt, ctx) {
  let ok = true;
  if (typeof out.value === "number" && out.value < 0) {
    ctx.fail(
      propAt("value"),
      `a Meter value is 0 or more (got ${out.value})`,
      "a Meter value is 0 or more; show negative changes in a Badge or Chart",
    );
    ok = false;
  }
  if (typeof out.max === "number" && out.max <= 0) {
    ctx.fail(propAt("max"), `Meter max must be greater than 0 (got ${out.max})`, PROP_HINTS["Meter.max"]);
    ok = false;
  }
  if (typeof out.target === "number" && out.target <= 0) {
    ctx.fail(propAt("target"), `Meter target must be greater than 0 (got ${out.target})`);
    ok = false;
  }
  return ok;
}

/** How a list of files is written: an option per file, its path, its name and its size, and the kept list beside it. */
const FILE_CHIPS_EXAMPLE =
  '"options": { "path": "/files/offered" } over [{ "value": "outbox/q3.pdf", "label": "q3.pdf", "description": "240 KB" }], "value": { "path": "/files/kept" } over ["outbox/q3.pdf"]';

/**
 * The first fault in a list of files, written or in the data, past the option shape every ChoicePicker holds. A chip
 * shows its label and the answer carries its path, so the label is the path's own file name, written out: a label
 * that said `q3.pdf` over `private/diary.txt` would have the person keep a file they never saw named, and an empty or
 * bound one would hide it. Each path is offered once, since the answer names files by their paths. Undefined when
 * there is none.
 */
function fileListProblem(options) {
  const seen = new Set();
  const names = new Set();
  for (const [index, option] of options.entries()) {
    if (typeof option.value === "string" && FILE_NAME_HIDDEN.test(option.value)) {
      return {
        index,
        key: "value",
        message:
          "a file's path holds a character that draws as nothing or as space, so its chip could show another name",
      };
    }
    const name = typeof option.value === "string" ? option.value.split("/").at(-1) : undefined;
    if (!name || option.label !== name) {
      return {
        index,
        key: "label",
        message: `a file is shown by its name: label is the last part of its path${name ? `, "${name}"` : ""}`,
      };
    }
    if (
      option.description !== undefined &&
      (option.description.length > FILE_SIZE_MAX_CHARS || !FILE_SIZE.test(option.description))
    ) {
      return { index, key: "description", message: 'a file\'s description is its size, a figure and a unit: "240 KB"' };
    }
    if (seen.has(option.value)) {
      return { index, key: "value", message: `"${option.value}" is offered twice` };
    }
    seen.add(option.value);
    // Names the person could not tell apart: the same letters in another case or width (NFKC, then case folded).
    const folded = option.label.normalize("NFKC").toUpperCase().toLowerCase();
    if (names.has(folded)) {
      return {
        index,
        key: "label",
        message: `two files have the same name, "${option.label}", which the person could not tell apart`,
      };
    }
    names.add(folded);
  }
  return undefined;
}

/**
 * A ChoicePicker that draws files (`displayStyle: "files"`): the files an agent prepared, for the person to open or
 * take off before they go (an email's attachments), as Gmail's compose shows them. Several are kept from those
 * offered and nothing is ever added: the variant is `multipleSelection`, and it takes no `allowCustom` (an own answer
 * is a path the agent never offered), no `filterable` and no `max` (every file starts kept). `value` binds the kept
 * list at an absolute path, which the press carries; written options are none to `FILE_CHIPS_MAX` (none is an email
 * with nothing attached, which the chat draws as no row at all), each named and offered once, and bound ones sit at an
 * absolute path, held in the data by `checkBoundLists`. Each option's value is
 * a path in the chat's workspace, which the runtime holds as it holds a workspace picture (`ui-cards/file-chips-check.ts`).
 */
function checkFileChips(out, propAt, ctx) {
  let ok = true;
  if (out.variant !== "multipleSelection") {
    ctx.fail(
      propAt(out.variant === undefined ? "displayStyle" : "variant"),
      "a list of files keeps several of them: its variant is multipleSelection",
      '"variant": "multipleSelection"',
    );
    ok = false;
  }
  const refused = [
    [
      "allowCustom",
      out.allowCustom === true,
      "the person takes files off and never adds one; they ask you for another",
    ],
    ["filterable", out.filterable === true, "a list of files is short enough to read whole"],
    ["max", out.max !== undefined, "every file starts kept"],
  ];
  for (const [key, given, why] of refused) {
    if (given) {
      ctx.fail(propAt(key), `a list of files takes no ${key}: ${why}`, `leave ${key} out`);
      ok = false;
    }
  }
  if (!isBinding(out.value) || !out.value.path.startsWith("/")) {
    ctx.fail(
      propAt("value"),
      "a list of files binds value to the kept list, every file's path to start",
      FILE_CHIPS_EXAMPLE,
    );
    ok = false;
  } else if (!FILE_KEPT_PATH.test(out.value.path)) {
    ctx.fail(
      propAt("value"),
      "a list of files binds its kept list at a plain path: segments of letters, digits, _ and -",
      '"value": { "path": "/attachments/kept" }',
    );
    ok = false;
  }
  if (isBinding(out.options)) {
    if (!FILE_KEPT_PATH.test(out.options.path)) {
      ctx.fail(
        propAt("options"),
        "a list of files binds its files at a plain path: segments of letters, digits, _ and -",
        FILE_CHIPS_EXAMPLE,
      );
      ok = false;
    }
  } else if (Array.isArray(out.options)) {
    if (out.options.length > FILE_CHIPS_MAX) {
      ctx.fail(
        propAt("options"),
        `at most ${FILE_CHIPS_MAX} files (got ${out.options.length})`,
        LIST_CAP_HINTS["ChoicePicker.files"],
      );
      ok = false;
    } else {
      const problem = fileListProblem(out.options);
      if (problem) {
        ctx.fail(propAt("options") + pointer(problem.index, problem.key), problem.message, FILE_CHIPS_EXAMPLE);
        ok = false;
      }
    }
  }
  return ok;
}

/** Every absolute `{ path }` a prop holds at any depth (bindings, templates, contexts, calls' args), with its pointer. */
function absoluteBindings(value, at, out, depth = 0) {
  if (depth > MAX_EXPRESSION_DEPTH * 2 || !value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => absoluteBindings(item, at + pointer(i), out, depth + 1));
    return;
  }
  if (typeof value.path === "string" && value.path.startsWith("/")) {
    out.push({ path: value.path, at: at + pointer("path") });
  }
  for (const [key, inner] of Object.entries(value)) {
    if (key !== "path") {
      absoluteBindings(inner, at + pointer(key), out, depth + 1);
    }
  }
}

/** Whether two pointers name the same place, or one sits inside the other. */
function nests(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Only a list of files binds its files and its kept list (`checkFileChips`). The door reads a field's options off the
 * last component bound to it, and the answer's lines off the list, so any other binding at, under or over either place
 * could hand the person's kept list another set of paths: a second picker writing the kept list with its own options
 * (a path never offered then passes), a field writing over both lists, a press carrying the kept list as its context,
 * a template drawing the offered files elsewhere. The list's own props may read its kept list (a check), and its files
 * and kept list sit apart. Refused at the first such binding.
 */
function checkFileChipBindings(all, ctx) {
  const held = [];
  for (const list of all.filter((component) => isFileChips(component.component, component))) {
    const kept = isBinding(list.value) && list.value.path.startsWith("/") ? list.value.path : null;
    const offered = isBinding(list.options) && list.options.path.startsWith("/") ? list.options.path : null;
    if (kept && offered && nests(kept, offered)) {
      ctx.fail(
        pointer("components", list.index, "options"),
        "a list of files keeps its files and its kept list apart in the data, neither inside the other",
        FILE_CHIPS_EXAMPLE,
      );
      return;
    }
    for (const path of [kept, offered]) {
      if (path) {
        held.push({ path, owner: list.id });
      }
    }
  }
  if (held.length === 0) {
    return;
  }
  for (const component of all) {
    const at = component.index >= 0 ? pointer("components", component.index) : pointer("components");
    const found = [];
    for (const [key, value] of Object.entries(component)) {
      if (key !== "id" && key !== "component" && key !== "index") {
        absoluteBindings(value, at + pointer(key), found);
      }
    }
    for (const binding of found) {
      const clash = held.find((place) => place.owner !== component.id && nests(binding.path, place.path));
      if (clash) {
        ctx.fail(
          binding.at,
          `${binding.path} is where the list of files "${clash.owner}" keeps its files: only the list of files binds there`,
          "bind this elsewhere in the data",
        );
        return;
      }
    }
  }
}

/**
 * What hides a child from the person until they act, by the parent and the reference to the child: a tab's panel, a
 * disclosure's body, a deck's cards, a form's later steps, a choice's rows and their detail. Undefined where the child
 * is always drawn.
 */
function hidingContainer(parent, ref) {
  switch (parent.component) {
    case "Tabs":
      return "a tab";
    case "Disclosure":
      return "a disclosure";
    case "CardStack":
      return "a deck";
    case "ChoiceCards":
      return "a choice";
    case "FormFlow":
      return ref.at.endsWith("/children/0") ? undefined : "a later step of a form";
    default:
      return undefined;
  }
}

/**
 * A list of files sits where the person always sees it (`checkFileChips`): every file starts kept, so a list inside a
 * tab, a disclosure, a deck, a form's later step or a choice, or one no part of the card draws, would send every file
 * on a press by someone who never saw them. Refused at the list.
 */
function checkFileChipsInSight(all, byId, ctx) {
  const lists = all.filter((component) => isFileChips(component.component, component));
  if (lists.length === 0) {
    return;
  }
  const inSight = new Set();
  const hidden = new Map();
  const visit = (id, hider, depth, trail) => {
    const component = byId.get(id);
    if (!component || depth > LIMITS.maxDepth || trail.has(id)) {
      return;
    }
    if (hider) {
      if (!hidden.has(id)) {
        hidden.set(id, hider);
      }
    } else {
      inSight.add(id);
    }
    const next = new Set(trail).add(id);
    for (const ref of childReferences(component)) {
      visit(ref.id, hider ?? hidingContainer(component, ref), depth + 1, next);
    }
  };
  visit("root", undefined, 1, new Set());
  for (const list of lists) {
    if (inSight.has(list.id) && !hidden.has(list.id)) {
      continue;
    }
    const where = hidden.get(list.id);
    ctx.fail(
      pointer("components", Math.max(0, list.index)),
      `a list of files goes where the person always sees it, ${where ? `not inside ${where}` : "and no part of this card draws it"}: every file starts kept`,
      "put it in the card's own column, or on a form's first step",
    );
    return;
  }
}

/**
 * The links that open a card's collapsed fields (`TextField.collapsed`), by the id of the field each link sits in: in a
 * Column, a collapsed field opens from a link inside the box of the nearest TextField before it that is not collapsed,
 * at the box's end, with only collapsed fields between (an email's Cc and Bcc in its To line, operator 2026-11-07). That
 * field is one line (`shortText` or `number`), since a box of several lines has no end of its line to hold them. Each
 * link is the field's id and its label, as the card writes it. A collapsed field with no such field before it, a bound
 * label or `required` has no link: the canon refuses it (`checkComposeFields`) and the renderer, which reads the card
 * through this same function, draws it open.
 *
 * @param {unknown} components
 * @returns {Map<string, Array<{ id: string, label: string }>>}
 */
export function readCollapsedFields(components) {
  const list = Array.isArray(components) ? components.filter(isPlainObject) : [];
  const byId = new Map(list.map((component) => [component.id, component]));
  const links = new Map();
  for (const column of list) {
    if (column.component !== "Column" || !Array.isArray(column.children)) {
      continue;
    }
    let under;
    for (const id of column.children) {
      const field = byId.get(id);
      if (field?.component !== "TextField") {
        under = undefined;
      } else if (field.collapsed !== true) {
        under =
          field.variant === undefined || field.variant === "shortText" || field.variant === "number"
            ? field.id
            : undefined;
      } else if (under !== undefined && typeof field.label === "string" && field.required !== true) {
        links.set(under, [...(links.get(under) ?? []), { id: field.id, label: field.label }]);
      }
    }
  }
  return links;
}

/**
 * A card drawn as a mail client's compose window: a head with no title (`Column.hideTitle`), a label inside its field
 * (`TextField.labelStyle`) and a field behind a link (`TextField.collapsed`). The title is the card's, so only the root
 * leaves it out. A label inside its field sits before one line of text. A collapsed field is optional, since a link
 * nobody follows must not hold the card back; named by a label written in the card, which its link says; drawn with
 * that label once open; one field of the card, never repeated per item, since one link opens it; and in a Column after
 * the TextField its link sits under (`readCollapsedFields`).
 */
function checkComposeFields(all, byId, parents, ctx) {
  const links = readCollapsedFields(all);
  const linked = new Set([...links.values()].flat().map((link) => link.id));
  const templated = new Set(
    all.flatMap((component) =>
      childReferences(component)
        .filter((ref) => ref.template)
        .map((ref) => ref.id),
    ),
  );
  for (const component of all) {
    const at = (prop) => pointer("components", Math.max(0, component.index), prop);
    if (component.component === "Column" && component.hideTitle !== undefined && component.id !== "root") {
      ctx.fail(
        at("hideTitle"),
        "hideTitle is the card's: only the root Column takes it",
        "set it on the Column whose id is root",
      );
      continue;
    }
    if (component.component !== "TextField") {
      continue;
    }
    if (
      component.labelStyle === "inline" &&
      component.variant !== undefined &&
      component.variant !== "shortText" &&
      component.variant !== "number"
    ) {
      ctx.fail(
        at("labelStyle"),
        "an inline label sits inside a field of one line",
        'use it with variant "shortText" or "number"; a field of several lines takes labelStyle "above" or "hidden"',
      );
      continue;
    }
    if (component.collapsed !== true) {
      continue;
    }
    if (component.required === true) {
      ctx.fail(
        at("required"),
        "a collapsed field is optional: a required one is never hidden behind a link",
        "leave required out, or leave collapsed out",
      );
    } else if (typeof component.label !== "string") {
      ctx.fail(at("label"), "a collapsed field's label is its link's words: write it in the card", '"label": "Cc"');
    } else if (component.labelStyle === "hidden") {
      ctx.fail(
        at("labelStyle"),
        "a collapsed field shows its label once its link opens it",
        'leave labelStyle out, or use "inline"',
      );
    } else if (
      templated.has(component.id) ||
      hasAncestorWhere(component.id, (parent) => templated.has(parent.id), byId, parents)
    ) {
      ctx.fail(
        at("collapsed"),
        "a collapsed field is one field of the card, never repeated per item",
        "leave collapsed out of a field drawn per item",
      );
    } else if (!linked.has(component.id)) {
      ctx.fail(
        at("collapsed"),
        "a collapsed field opens from a link inside the one-line TextField before it",
        "put it in a Column, right after a TextField of one line (shortText or number) that is not collapsed, or after another collapsed field that follows one",
      );
    }
  }
}

/**
 * What each action reads as once it answers the card, from the buttons that raise it (`Button.doneLabel`): the action's
 * name to its word ("send" to "Sent"). An action no button names is not in it, and reads "Answered" and "Done". The
 * canon's check, the door's and the renderer read a card's words through this one function.
 *
 * @param {unknown} components
 * @returns {Map<string, string>}
 */
export function readDoneLabels(components) {
  const words = new Map();
  for (const component of Array.isArray(components) ? components : []) {
    const name =
      isPlainObject(component) && component.component === "Button" ? component.action?.event?.name : undefined;
    if (typeof name === "string" && typeof component.doneLabel === "string" && !words.has(name)) {
      words.set(name, component.doneLabel);
    }
  }
  return words;
}

/**
 * The fields a person edits in place: the `value` an input, a choice or a segmented control binds at an absolute path,
 * in card order, each once. A vault field's value is a capture and never one of them, and a value bound inside a
 * repeated item names no one path. What the browser saves as the person types (`ui.cards.saveValues`), what tells a
 * button the card has changed (`Button.changedLabel`) and what the agent reads back are these fields alike.
 *
 * @param {unknown} components
 * @returns {string[]}
 */
export function readEditableFieldPaths(components) {
  const paths = [];
  for (const component of Array.isArray(components) ? components : []) {
    const name = isPlainObject(component) ? component.component : undefined;
    const editable =
      name !== "VaultField" &&
      (INPUT_COMPONENT_NAMES.includes(name) || CHOICE_COMPONENT_NAMES.includes(name) || name === "Segmented");
    const path = editable && isBinding(component.value) ? component.value.path : undefined;
    if (typeof path === "string" && path.startsWith("/") && !VAULT_PATH_PATTERN.test(path) && !paths.includes(path)) {
      paths.push(path);
    }
  }
  return paths;
}

/**
 * Whether a field holds what it held: equal values, or two empty ones (nothing, "", an empty list), so typing a word
 * and taking it out again is no change. Lists compare in order, records by their keys.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function sameFieldValue(a, b) {
  const empty = (value) =>
    value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  if (empty(a) || empty(b)) {
    return empty(a) && empty(b);
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) {
    return a === b;
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameFieldValue(a[key], b[key]))
  );
}

/**
 * A button's `doneLabel` is a word or two on one line, drawn where "Done" and "Answered" were, so it holds visible
 * characters and no line break, and every button that raises one action reads it alike: the card's head names the
 * action's word, not a button's. Whether the action answers the card is the door's to say (`ui-cards/build.ts`), since
 * the final actions are not part of the card. A `changedLabel` is a word or two on one line too, on a card with a field
 * the person can change, since it is drawn only once one has.
 */
/**
 * The notes field each action asks for (`Button.notes`): the action's name to the path of the TextField whose value
 * is the person's notes on the press, from the first button that raises it and names one. The press's own changes are
 * the other fields': with none of them changed, the press needs the notes written. The canon's check, the door and the
 * renderer read it through this one function.
 *
 * @param {unknown} components
 * @returns {Map<string, string>}
 */
export function readNotesFields(components) {
  const notes = new Map();
  for (const component of Array.isArray(components) ? components : []) {
    const name =
      isPlainObject(component) && component.component === "Button" ? component.action?.event?.name : undefined;
    if (typeof name === "string" && typeof component.notes === "string" && !notes.has(name)) {
      notes.set(name, component.notes);
    }
  }
  return notes;
}

/**
 * Whether a press may go: an action that names a notes field (`Button.notes`) needs, when none of the card's other
 * input fields differs from what it drew, its notes written. `values` are the press's, keyed by path without the
 * slash; `data` is what the card drew. Returns the notes field's key that the press is missing, or null.
 *
 * @param {unknown} components
 * @param {unknown} data
 * @param {string} action
 * @param {Record<string, unknown>} values
 * @returns {string | null}
 */
export function missingNotes(components, data, action, values) {
  const path = readNotesFields(components).get(action);
  if (path === undefined) {
    return null;
  }
  const key = path.slice(1);
  const changed = readEditableFieldPaths(components).some(
    (field) =>
      field !== path &&
      Object.prototype.hasOwnProperty.call(values, field.slice(1)) &&
      !sameFieldValue(values[field.slice(1)], resolveBindingPath(field, data, "")),
  );
  const written = typeof values[key] === "string" && values[key].trim() !== "";
  return changed || written ? null : key;
}

/**
 * A button's `notes` names a TextField of the card the person writes in, by the path its value binds, and every
 * button that raises one action names the same one.
 */
function checkNotesFields(all, ctx) {
  const editable = new Set(readEditableFieldPaths(all));
  const texts = new Set(
    all.filter((component) => component.component === "TextField").map((component) => component.value?.path),
  );
  const named = readNotesFields(all);
  for (const component of all) {
    if (component.component !== "Button" || component.notes === undefined) {
      continue;
    }
    const at = pointer("components", Math.max(0, component.index), "notes");
    if (!editable.has(component.notes) || !texts.has(component.notes)) {
      ctx.fail(at, "notes names the path a TextField of this card binds its value to", '"notes": "/notes"');
    } else if (named.get(component.action?.event?.name) !== component.notes) {
      ctx.fail(at, `the buttons that raise "${component.action?.event?.name}" name one notes field`);
    }
  }
}

function checkDoneLabels(all, ctx) {
  const words = readDoneLabels(all);
  const editable = readEditableFieldPaths(all).length > 0;
  for (const component of all) {
    if (component.component === "Button" && component.changedLabel !== undefined) {
      const at = pointer("components", Math.max(0, component.index), "changedLabel");
      const word = component.changedLabel;
      if (typeof word !== "string" || !word.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(word)) {
        ctx.fail(at, "a changedLabel is a word or two on one line", '"changedLabel": "Review changes"');
      } else if (!editable) {
        ctx.fail(
          at,
          "a changedLabel is drawn once the person changes a field, and this card has none",
          "leave changedLabel out, or bind an input's value to the data",
        );
      }
    }
    if (component.component !== "Button" || component.doneLabel === undefined) {
      continue;
    }
    const at = pointer("components", Math.max(0, component.index), "doneLabel");
    const word = component.doneLabel;
    if (typeof word !== "string" || !word.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(word)) {
      ctx.fail(at, "a doneLabel is a word or two on one line", '"doneLabel": "Sent"');
    } else if (words.get(component.action?.event?.name) !== word) {
      ctx.fail(
        at,
        `the buttons that raise "${component.action?.event?.name}" read it alike: one doneLabel for the action`,
        `"doneLabel": ${JSON.stringify(words.get(component.action?.event?.name))}`,
      );
    }
  }
}

/** Props dropped without a word, with the reason in the header. */
const DROPPED_PROPS = new Set(["theme", "validationRegexp", "regex"]);

/**
 * Validate and normalise one component's props against its spec. Returns the
 * normalised flat component or undefined (errors recorded). The Button
 * shorthand is compiled here; the components it generates are appended to
 * `generated`.
 */
function checkProps(component, spec, ctx, actions, generated) {
  const { raw, propAt, name } = component;
  const out = { id: component.id, component: name };
  let failed = false;

  for (const key of Object.keys(raw)) {
    if (key === "id" || key === "component" || DROPPED_PROPS.has(key)) {
      continue;
    }
    if (PROTOTYPE_KEYS.has(key)) {
      ctx.fail(propAt(key), `${key} is not a property`);
      failed = true;
      continue;
    }
    const propSpec = spec.props[key];
    if (!propSpec) {
      const hint = nearest(key, Object.keys(spec.props));
      ctx.fail(
        propAt(key),
        `${name} has no property ${key}`,
        hint ? `did you mean ${hint}?` : `${name} takes ${Object.keys(spec.props).join(", ")}`,
      );
      failed = true;
      continue;
    }
    const at = propAt(key);
    const before = ctx.errors.length;
    const value = normaliseProp(name, key, raw[key], at, ctx);
    if (value === undefined) {
      failed ||= ctx.errors.length > before;
      continue;
    }
    let checked;
    switch (propSpec.kind) {
      case "string":
      case "number":
      case "boolean": {
        if (!propSpec.bindable && (isBinding(value) || isCall(value))) {
          ctx.fail(at, `${key} takes a literal ${propSpec.kind}, not a binding`);
          failed = true;
          continue;
        }
        checked = checkDynamic(value, propSpec.kind, at, ctx, 0, { max: propSpec.max });
        break;
      }
      case "enum": {
        if (propSpec.bindable && isBinding(value)) {
          // A bound enum prop (Badge.tone: the status card's live pill moves
          // through ui_update on the data). The literal rule still holds for a
          // literal; a function call is not taken, since its result could not
          // be held to the enum here.
          checked = checkPath(value.path, at + pointer("path"), ctx, false) ? { path: value.path } : undefined;
          break;
        }
        if (!propSpec.enum.includes(value)) {
          if (name === "TextField" && key === "variant" && value === "obscured") {
            ctx.fail(
              at,
              "obscured text fields are not available",
              "a secret belongs in a VaultField, whose value binds under /__vault/",
            );
          } else if (key === "icon" || key === "iconEnd" || key === "name") {
            const reserved = typeof value === "string" && RESERVED_ICONS.includes(value);
            const hint = reserved ? "that icon is reserved for Arc's own chrome; pick another" : iconHint(value);
            ctx.fail(
              at,
              reserved ? `icon "${value}" is reserved` : `unknown icon "${String(value)}"`,
              reserved ? hint : hint ? `did you mean ${hint}?` : "one of the catalogue icons",
            );
          } else {
            const hint = typeof value === "string" ? nearest(value, propSpec.enum) : null;
            ctx.fail(
              at,
              `${key} must be one of ${propSpec.enum.join(", ")}`,
              hint ? `did you mean ${hint}?` : undefined,
            );
          }
          failed = true;
          continue;
        }
        checked = value;
        break;
      }
      case "binding": {
        if (!isBinding(value)) {
          ctx.fail(
            at,
            `${key} must be a binding`,
            name === "VaultField" ? '{ "path": "/__vault/stripe-api-key" }' : '{ "path": "/..." }',
          );
          failed = true;
          continue;
        }
        if (name === "VaultField") {
          if (!VAULT_PATH_PATTERN.test(value.path)) {
            ctx.fail(
              at + pointer("path"),
              "a VaultField value binds under /__vault/<name>",
              "<name>: letters, digits, dot, dash or underscore, alphanumeric first, at most 128",
            );
            failed = true;
            continue;
          }
          checked = { path: value.path };
        } else {
          checked = checkPath(value.path, at + pointer("path"), ctx, false) ? { path: value.path } : undefined;
        }
        break;
      }
      case "child": {
        checked = checkChild(value, at, ctx);
        break;
      }
      case "children": {
        checked = checkChildren(value, at, ctx);
        break;
      }
      case "action": {
        checked = checkAction(value, at, ctx, actions);
        break;
      }
      case "checks": {
        checked = checkChecks(value, at, ctx);
        break;
      }
      case "object": {
        if (isBinding(value)) {
          if (!propSpec.bindable) {
            ctx.fail(at, `${key} takes a literal value, not a binding`);
            failed = true;
            continue;
          }
          checked = checkPath(value.path, at + pointer("path"), ctx, false) ? { path: value.path } : undefined;
          break;
        }
        const shape = OBJECT_SHAPES[`${name}.${key}`] ?? OBJECT_SHAPES[key];
        checked = shape ? shape(value, at, ctx) : undefined;
        if (!shape) {
          ctx.fail(at, `${key} has no known shape`);
        }
        break;
      }
      default: {
        ctx.fail(at, `${key} has an unknown kind`);
      }
    }
    if (checked === undefined) {
      const last = ctx.errors.length > before ? ctx.errors[ctx.errors.length - 1] : undefined;
      const hint = PROP_HINTS[`${name}.${key}`] ?? literalListHint(name, key, value);
      if (last && !last.hint && hint) {
        last.hint = hint;
      }
      failed = true;
      continue;
    }
    out[key] = checked;
  }

  // Literal link and media URLs: a Link's, and the page a Card opens (DECISIONS 74), on the one allow-list.
  if (!failed && (name === "Link" || name === "Card") && typeof out.href === "string" && !isAllowedLinkHref(out.href)) {
    ctx.fail(
      propAt("href"),
      `${name === "Card" ? "a card" : "a link"} opens ${LINK_PROTOCOLS.join(", ")}, a page in Arc (a path starting with /) or a workspace:// file`,
      `allowed: ${LINK_PROTOCOLS.join(", ")}, a path in Arc such as /chat/..., or workspace://<id>/<path>`,
    );
    failed = true;
  }
  if (!failed && name === "Mark" && !checkMarkLiterals(out, propAt, ctx)) {
    failed = true;
  }
  if (
    !failed &&
    (name === "Image" || name === "AudioPlayer") &&
    typeof out.url === "string" &&
    !isAllowedMediaUrl(out.url)
  ) {
    ctx.fail(propAt("url"), `${name === "Image" ? "a picture" : "a sound"} loads from https: only, and never an SVG`);
    failed = true;
  }

  // Literal ratings: a scale of whole stars, a value on it, a whole count.
  if (!failed && name === "Rating" && !checkRatingLiterals(out, propAt, ctx)) {
    failed = true;
  }

  // A Stepper's literal progress, a share from 0 to 1 (DECISIONS 67).
  if (!failed && name === "Stepper" && !checkStepperLiterals(out, propAt, ctx)) {
    failed = true;
  }

  // A form's step titles, one per step in the order of its children (DECISIONS 67).
  if (
    !failed &&
    name === "FormFlow" &&
    Array.isArray(out.steps) &&
    Array.isArray(out.children) &&
    out.steps.length !== out.children.length
  ) {
    ctx.fail(
      propAt("steps"),
      `one title per step: ${out.children.length} ${out.children.length === 1 ? "step" : "steps"}, ${out.steps.length} ${out.steps.length === 1 ? "title" : "titles"}`,
      'steps[i] names children[i]; give each step its { "title": ... }, in order',
    );
    failed = true;
  }

  // A written reveal's two slips (ruling 16, DECISIONS 88): one answer in a list on a single pick, a lone answer on a
  // multi-pick. Whether the answers are options, and one per pick, is the graph pass's (`checkChoiceReveal`).
  if (!failed && name === "ChoiceCards" && isPlainObject(out.reveal) && !isBinding(out.reveal)) {
    const several = out.variant === "multipleSelection";
    if (several && typeof out.reveal.answer === "string") {
      out.reveal = { ...out.reveal, answer: [out.reveal.answer] };
    } else if (!several && Array.isArray(out.reveal.answer) && out.reveal.answer.length === 1) {
      out.reveal = { ...out.reveal, answer: out.reveal.answer[0] };
    }
  }

  // A ChoicePicker offers at least one option, except a list of files, which may offer none (an email with nothing
  // attached): its count is the files' own, none to FILE_CHIPS_MAX.
  if (
    name === "ChoicePicker" &&
    out.displayStyle !== "files" &&
    Array.isArray(out.options) &&
    out.options.length === 0
  ) {
    ctx.fail(propAt("options"), `between 1 and ${LIMITS.maxListItems} options (got 0)`);
    failed = true;
  }

  // A list of files: several kept from those offered, the kept list bound, nothing the person can add.
  if (!failed && name === "ChoicePicker" && out.displayStyle === "files" && !checkFileChips(out, propAt, ctx)) {
    failed = true;
  }

  // A Table's written rows against its columns (DECISIONS 86), a row written as a list stored as its record.
  if (!failed && name === "Table" && !checkTableLiterals(out, propAt, ctx)) {
    failed = true;
  }

  // A Chart's written points against its kind, its highlight and its second series (DECISIONS 92; D-1204), checked even
  // after a prop of it failed, so one refusal names everything wrong with it (live check 2026-10-12, R46).
  if (name === "Chart" && !checkChartLiterals(out, propAt, ctx, (key) => component.raw[key] !== undefined)) {
    failed = true;
  }
  if (!failed && name === "OrgChart" && !checkOrgChartLiterals(out, propAt, ctx)) {
    failed = true;
  }
  if (!failed && name === "Flow" && !checkFlowLiterals(out, propAt, ctx)) {
    failed = true;
  }
  if (!failed && name === "Timeline" && !checkTimelineLiterals(out, propAt, ctx)) {
    failed = true;
  }
  if (!failed && name === "Meter" && !checkMeterLiterals(out, propAt, ctx)) {
    failed = true;
  }

  // The Button shorthand, compiled into the standard child form.
  if (!failed && name === "Button") {
    const hasShorthand = out.label !== undefined || out.icon !== undefined || out.iconEnd !== undefined;
    if (out.child !== undefined && hasShorthand) {
      ctx.fail(propAt("child"), "a Button takes either child or the label/icon shorthand, not both");
      failed = true;
    } else if (out.child === undefined && !hasShorthand) {
      ctx.fail(
        propAt("child"),
        "a Button needs a child, or a label and/or icon",
        '{ "id": "ok", "component": "Button", "label": "Approve", "action": { "event": { "name": "approve" } } }',
      );
      failed = true;
    } else if (hasShorthand && component.id.length > MAX_SHORTHAND_BUTTON_ID) {
      // The compiled parts are `<id>__content` and friends, and they must fit ID_PATTERN too.
      ctx.fail(
        propAt("id"),
        `a Button using the label/icon shorthand needs an id of at most ${MAX_SHORTHAND_BUTTON_ID} characters`,
      );
      failed = true;
    } else if (hasShorthand) {
      const parts = [];
      const base = `${component.id}__`;
      if (out.icon !== undefined) {
        parts.push({ id: `${base}icon`, component: "Icon", name: out.icon });
      }
      if (out.label !== undefined) {
        parts.push({ id: `${base}label`, component: "Text", text: out.label });
      }
      if (out.iconEnd !== undefined) {
        parts.push({ id: `${base}iconEnd`, component: "Icon", name: out.iconEnd });
      }
      if (parts.length === 1) {
        out.child = parts[0].id;
      } else {
        const row = { id: `${base}content`, component: "Row", children: parts.map((part) => part.id), align: "center" };
        parts.push(row);
        out.child = row.id;
      }
      generated.push(...parts);
      if (out.label === undefined) {
        // Icon-only: the accessibility label comes from the icon name.
        const iconName = out.icon ?? out.iconEnd;
        const spoken = iconName.replace(/-\d+$/, "").replace(/-/g, " ");
        out.accessibility = {
          ...out.accessibility,
          label: out.accessibility?.label ?? spoken.charAt(0).toUpperCase() + spoken.slice(1),
        };
      }
      delete out.label;
      delete out.icon;
      delete out.iconEnd;
    }
  }

  // Required props, after the shorthand has had its chance to supply `child`.
  for (const [key, propSpec] of Object.entries(spec.props)) {
    if (propSpec.required && out[key] === undefined && raw[key] === undefined) {
      ctx.fail(propAt(key), `${name} needs ${key}`, PROP_HINTS[`${name}.${key}`]);
      failed = true;
    }
  }

  return failed ? undefined : out;
}

/** The ids a stored component references, with the input pointer of each reference. */
function childReferences(component) {
  const refs = [];
  const base = pointer("components", component.index);
  if (typeof component.child === "string") {
    refs.push({ id: component.child, at: base + pointer("child") });
  }
  if (Array.isArray(component.children)) {
    component.children.forEach((id, i) => refs.push({ id, at: base + pointer("children", i) }));
  } else if (isPlainObject(component.children)) {
    refs.push({ id: component.children.componentId, at: base + pointer("children", "componentId"), template: true });
  }
  // A choice's row detail (DECISIONS 67) is a template too, and so is a deck's back (DECISIONS 88).
  if (isPlainObject(component.detail)) {
    refs.push({ id: component.detail.componentId, at: base + pointer("detail", "componentId"), template: true });
  }
  if (isPlainObject(component.back)) {
    refs.push({ id: component.back.componentId, at: base + pointer("back", "componentId"), template: true });
  }
  if (Array.isArray(component.tabs)) {
    component.tabs.forEach((tab, i) => refs.push({ id: tab.child, at: base + pointer("tabs", i, "child") }));
  }
  return refs;
}

/**
 * Validate a card and return it normalised, or the located errors.
 *
 * `input` is `{ components, root?, data? }`. `components` is the flat A2UI
 * list; `root` may only be "root"; `data` is the data model, checked with
 * `validateDataModel` when present. A v0.9.1 `updateComponents` envelope is
 * unwrapped. The result's `card` is `{ version, root, components }`, with the
 * shorthand compiled, dropped props gone, calls normalised and the generated
 * components appended.
 */
export function validateCardStructure(input) {
  const ctx = makeContext();
  let card;
  try {
    card = validate(input, ctx);
  } catch (error) {
    // A validator that throws on model output takes the tool down with it.
    ctx.fail("", `the card could not be read: ${error instanceof Error ? error.message : String(error)}`);
    card = undefined;
  }
  if (ctx.errors.length > 0 || card === undefined) {
    return { ok: false, errors: ctx.errors.slice(0, MAX_ERRORS) };
  }
  return { ok: true, card };
}

function validate(input, ctx) {
  if (!isPlainObject(input)) {
    ctx.fail(
      "",
      "a card is an object with a components array",
      '{ "components": [ { "id": "root", "component": "Column", "children": [] } ] }',
    );
    return undefined;
  }
  let components = input.components;
  if (
    components === undefined &&
    isPlainObject(input.updateComponents) &&
    Array.isArray(input.updateComponents.components)
  ) {
    components = input.updateComponents.components;
  }
  for (const [key, hint] of Object.entries(V08_KEYS)) {
    if (input[key] !== undefined) {
      ctx.fail(pointer(key), `${key} is the A2UI v0.8 form; cards are v0.9.1`, hint);
    }
  }
  for (const key of Object.keys(input)) {
    if (
      ["components", "root", "data", "version", "theme", "updateComponents", "surfaceId", "catalogId"].includes(key) ||
      Object.prototype.hasOwnProperty.call(V08_KEYS, key)
    ) {
      continue;
    }
    ctx.fail(pointer(key), `a card has no ${key}`, "a card is { components, root?, data? }");
  }
  if (input.root !== undefined && input.root !== "root") {
    ctx.fail(pointer("root"), 'root is always "root"', "the root component is the one whose id is root");
  }
  if (!Array.isArray(components) || components.length === 0) {
    ctx.fail(pointer("components"), "components must be a non-empty array");
    return undefined;
  }
  if (components.length > LIMITS.maxComponents) {
    ctx.fail(
      pointer("components"),
      `at most ${LIMITS.maxComponents} components (got ${components.length})`,
      "put repeated items in the data model and draw them with one template",
    );
    return undefined;
  }
  if (input.data !== undefined) {
    const data = validateDataModel(input.data);
    if (!data.ok) {
      for (const error of data.errors) {
        ctx.fail(error.path, error.message, error.hint);
      }
    }
  }

  // Pass A: shape, names, ids.
  const read = [];
  const seen = new Map();
  for (const [index, entry] of components.entries()) {
    const component = readComponent(entry, index, ctx);
    if (!component) {
      continue;
    }
    const idAt = component.propAt("id");
    if (typeof component.id !== "string" || !ID_PATTERN.test(component.id)) {
      ctx.fail(
        idAt,
        "an id is a letter, then letters, digits, _ or -, at most 64 characters",
        component.id === undefined ? "every component needs an id" : undefined,
      );
      continue;
    }
    if (seen.has(component.id)) {
      ctx.fail(idAt, `duplicate id "${component.id}" (also at ${seen.get(component.id)})`);
      continue;
    }
    seen.set(component.id, idAt);
    if (!Object.prototype.hasOwnProperty.call(COMPONENTS, component.name)) {
      const hint = nearest(component.name, COMPONENT_NAMES);
      ctx.fail(
        component.at + pointer("component"),
        `unknown component "${component.name}"`,
        hint ? `did you mean ${hint}?` : `one of ${COMPONENT_NAMES.join(", ")}`,
      );
      continue;
    }
    read.push({ ...component, index });
  }
  if (!seen.has("root")) {
    ctx.fail(
      pointer("components"),
      'exactly one component must have the id "root"',
      "the root is the component everything else hangs off",
    );
  }

  // Pass B: props.
  const actions = new Set();
  const generated = [];
  const stored = [];
  for (const component of read) {
    const out = checkProps(component, COMPONENTS[component.name], ctx, actions, generated);
    if (out) {
      stored.push({ ...out, index: component.index });
    }
  }
  if (ctx.errors.length > 0) {
    return undefined;
  }
  for (const part of generated) {
    if (seen.has(part.id)) {
      ctx.fail(
        pointer("components"),
        `the id "${part.id}" is taken by a compiled button part`,
        "ids ending in __label, __icon, __iconEnd or __content are generated",
      );
      return undefined;
    }
    seen.set(part.id, "generated");
  }
  const all = [...stored, ...generated.map((part) => ({ ...part, index: -1 }))];
  if (all.length > LIMITS.maxComponents) {
    ctx.fail(
      pointer("components"),
      `at most ${LIMITS.maxComponents} stored components (${all.length} after compiling button shorthand)`,
    );
    return undefined;
  }
  if (actions.size > LIMITS.maxActionNames) {
    ctx.fail(pointer("components"), `at most ${LIMITS.maxActionNames} distinct action names (got ${actions.size})`);
  }

  // Pass C: the graph.
  const byId = new Map(all.map((component) => [component.id, component]));
  const parents = new Map();
  for (const component of all) {
    for (const ref of childReferences(component)) {
      const target = byId.get(ref.id);
      if (!target) {
        ctx.fail(
          ref.at,
          `no component has the id "${ref.id}"`,
          nearest(ref.id, [...byId.keys()]) ? `did you mean ${nearest(ref.id, [...byId.keys()])}?` : undefined,
        );
        continue;
      }
      if (!parents.has(ref.id)) {
        parents.set(ref.id, []);
      }
      parents.get(ref.id).push(component.id);
    }
  }
  if (ctx.errors.length > 0) {
    return undefined;
  }
  // Cycles and depth, from every node so an unreachable loop is still caught.
  const state = new Map();
  let cycleReported = false;
  const walk = (id, depth, trail) => {
    const component = byId.get(id);
    if (!component) {
      return 0;
    }
    if (state.get(id) === "open") {
      if (!cycleReported) {
        cycleReported = true;
        ctx.fail(
          pointer("components", Math.max(0, component.index)),
          `component "${id}" contains itself (${[...trail, id].join(" > ")})`,
          "a component may appear once in a tree; copy it under a new id",
        );
      }
      return 0;
    }
    if (state.get(id) === "done") {
      return state.get(`${id}:depth`);
    }
    state.set(id, "open");
    let deepest = 0;
    for (const ref of childReferences(component)) {
      deepest = Math.max(deepest, walk(ref.id, depth + 1, [...trail, id]));
    }
    state.set(id, "done");
    state.set(`${id}:depth`, deepest + 1);
    return deepest + 1;
  };
  const rootDepth = walk("root", 1, []);
  for (const component of all) {
    walk(component.id, 1, []);
  }
  if (rootDepth > LIMITS.maxDepth) {
    ctx.fail(
      pointer("components"),
      `the tree is ${rootDepth} deep; at most ${LIMITS.maxDepth}`,
      "flatten the layout: fewer nested Rows and Columns",
    );
  }

  // Vault fields: inside a FormFlow, at most LIMITS.maxVaultFields.
  const vaultFields = all.filter((component) => component.component === "VaultField");
  if (vaultFields.length > LIMITS.maxVaultFields) {
    ctx.fail(pointer("components"), `at most ${LIMITS.maxVaultFields} vault fields (got ${vaultFields.length})`);
  }
  for (const field of vaultFields) {
    if (!hasAncestor(field.id, "FormFlow", byId, parents)) {
      ctx.fail(
        pointer("components", field.index),
        `VaultField "${field.id}" must sit inside a FormFlow`,
        "a FormFlow owns the submit that stages the secret",
      );
    }
  }
  checkChoiceAnswers(all, byId, parents, ctx);
  checkDeckBacks(all, ctx);
  checkCardLinks(all, byId, parents, ctx);
  checkFileChipBindings(all, ctx);
  checkFileChipsInSight(all, byId, ctx);
  checkComposeFields(all, byId, parents, ctx);
  checkDoneLabels(all, ctx);
  checkNotesFields(all, ctx);
  if (ctx.errors.length > 0) {
    return undefined;
  }
  // A list in the data past the cap of the component that reads it, as a written one is refused above; a card that
  // draws past the node cap once its lists are expanded; a question whose pick the data already holds (DECISIONS 88);
  // and a list of files that does not start with every file kept.
  if (input.data !== undefined) {
    for (const checked of [
      checkBoundLists({ components: all }, input.data),
      checkRenderedNodes({ components: all }, input.data),
      checkUnpickedQuestions({ components: all }, input.data),
      checkFilesStartKept({ components: all }, input.data),
    ]) {
      if (!checked.ok) {
        for (const error of checked.errors) {
          ctx.fail(error.path, error.message, error.hint);
        }
        return undefined;
      }
    }
  }

  return {
    version: A2UI_VERSION,
    root: "root",
    components: all.map((component) => {
      const copy = { ...component };
      delete copy.index;
      return copy;
    }),
  };
}

/**
 * What a person answers through, besides a one-tap choice itself: an input, a
 * choice, a segmented control, a deck that picks, a deck that is marked card by
 * card (DECISIONS 88). A card holding one keeps the footer (DECISIONS 67): a tap
 * on the choice would answer before it is set.
 */
function answersThrough(component) {
  const name = component.component;
  return (
    INPUT_COMPONENT_NAMES.includes(name) ||
    CHOICE_COMPONENT_NAMES.includes(name) ||
    name === "Segmented" ||
    (name === "CardStack" &&
      ((component.choose !== undefined && component.choose !== false) ||
        (component.back !== undefined && isBinding(component.value))))
  );
}

/**
 * A question's reveal (DECISIONS 88): it follows an answer, so the choice needs its action; it marks the pick on the
 * options, so not under a table's columns, where a press already answers, nor beside a row's detail, which opens under
 * the pick as the note does; it is measured against the person's pick, so `value` is bound; a written answer is one of
 * the written options; and one pick has one right answer. A bound reveal, or bound options, are held in the data by
 * `checkBoundLists`. Each wrong use is refused at its prop with the way to write it.
 */
function checkChoiceReveal(component, at, ctx) {
  if (component.action === undefined) {
    ctx.fail(
      at("reveal"),
      "a reveal follows an answer: give the choice an action",
      '"action": { "event": { "name": "answer" } }',
    );
    return false;
  }
  if (component.layout === "columns") {
    ctx.fail(
      at("layout"),
      "a question that shows its answer draws its options to tap, not buttons under a table's columns",
      "leave layout out",
    );
    return false;
  }
  if (component.detail !== undefined) {
    ctx.fail(
      at("detail"),
      "a row's detail and a reveal both open under the pick: a question has the reveal",
      "leave detail out; the reveal's note says why",
    );
    return false;
  }
  if (!isBinding(component.value)) {
    ctx.fail(
      at("value"),
      "the pick a reveal is measured against is the person's: bind value",
      '"value": { "path": "/pick" }',
    );
    return false;
  }
  const reveal = component.reveal;
  if (!isPlainObject(reveal) || isBinding(reveal)) {
    return true;
  }
  const several = Array.isArray(reveal.answer);
  const answers = several ? reveal.answer : [reveal.answer];
  if (Array.isArray(component.options)) {
    const values = component.options.map((option) => option.value);
    const missing = answers.findIndex((answer) => !values.includes(answer));
    if (missing >= 0) {
      ctx.fail(
        at("reveal") + pointer("answer", ...(several ? [missing] : [])),
        `"${answers[missing]}" is not one of the options`,
        `one of: ${values.join(", ")}`,
      );
      return false;
    }
  }
  if (component.variant !== "multipleSelection" && answers.length > 1) {
    ctx.fail(at("reveal") + pointer("answer"), REVEAL_ONE_PICK, '"variant": "multipleSelection", with no autoSubmit');
    return false;
  }
  return true;
}

const REVEAL_ONE_PICK = "one pick has one right answer; several right need variant multipleSelection";

/**
 * A deck that turns over (DECISIONS 88): its back is one component repeated per card over the faces' own list, so a
 * card's back is that card's; and it marks each card, so it picks none. Each wrong use is refused at its prop.
 */
function checkDeckBacks(all, ctx) {
  for (const component of all) {
    if (component.component !== "CardStack" || component.back === undefined) {
      continue;
    }
    const at = (...parts) => pointer("components", component.index, ...parts);
    const { back, children } = component;
    if (!isPlainObject(back)) {
      ctx.fail(
        at("back"),
        "a card's back is one component repeated per card, over the same list as its children",
        PROP_HINTS["CardStack.back"],
      );
      continue;
    }
    if (!isPlainObject(children)) {
      ctx.fail(
        at("children"),
        "a deck that turns over draws its faces from a list, one component per card, as its backs",
        `"children": { "componentId": "front", "path": "${back.path}" }`,
      );
      continue;
    }
    if (children.path !== back.path) {
      ctx.fail(at("back", "path"), "a card's back reads the same list as its face", `"path": "${children.path}"`);
      continue;
    }
    if (component.choose !== undefined && component.choose !== false) {
      ctx.fail(
        at("choose"),
        "a deck that turns over marks each card; it picks none",
        "leave choose out: the deck's action answers with the marks",
      );
    }
  }
}

/**
 * A row's detail (DECISIONS 67): one component repeated per option, as the row
 * template is, unfolding under the one row picked before the footer's action.
 * So it needs rows, one pick and the footer; each wrong use is refused at the
 * detail with the way to write it.
 */
function checkChoiceDetail(component, at, ctx) {
  if (!isPlainObject(component.detail)) {
    ctx.fail(at, "a detail is one component repeated per option, not a list of ids", PROP_HINTS["ChoiceCards.detail"]);
    return false;
  }
  if (component.columns !== 1) {
    ctx.fail(at, "a detail unfolds under a row: draw the options as rows", '"columns": 1');
    return false;
  }
  if (component.variant === "multipleSelection") {
    ctx.fail(
      at,
      "a detail opens under the one row picked, and a multi-pick has none",
      "leave detail out, or let one be picked (variant mutuallyExclusive)",
    );
    return false;
  }
  if (component.autoSubmit === true) {
    ctx.fail(
      at,
      "a one-tap answer comes before the detail could be read",
      "leave autoSubmit out: the footer's action follows the detail",
    );
    return false;
  }
  return true;
}

/**
 * The answers a ChoiceCards gives on a press (DECISIONS 67, amending ruling
 * 28): `autoSubmit` answers on the tap with no footer, and `layout: "columns"`
 * draws a button under each column of a table, each press an answer. Only one
 * pick on a card with no other input can answer that way: a multi-pick, a
 * choice beside another input and a choice inside a form keep the footer, or
 * the form's own submit, and are refused at the prop with the way to write
 * them. A choice under a table's columns draws no rows, and needs as many
 * columns as it has options. A choice with no action answers nothing, so
 * neither prop asks anything of it.
 */
function checkChoiceAnswers(all, byId, parents, ctx) {
  for (const component of all) {
    if (component.component !== "ChoiceCards") {
      continue;
    }
    const columns = component.layout === "columns";
    const at = (prop) => pointer("components", component.index, prop);
    if (component.reveal !== undefined && !checkChoiceReveal(component, at, ctx)) {
      continue;
    }
    if (columns && (component.children !== undefined || component.detail !== undefined)) {
      const prop = component.children !== undefined ? "children" : "detail";
      ctx.fail(
        at(prop),
        'layout "columns" draws a button under each column, not rows',
        `leave ${prop} out; the table above draws each option`,
      );
      continue;
    }
    if (component.detail !== undefined && !checkChoiceDetail(component, at("detail"), ctx)) {
      continue;
    }
    const literal = Array.isArray(component.options) ? component.options.length : 0;
    if (columns && typeof component.columns === "number" && component.columns < literal) {
      ctx.fail(
        at("columns"),
        `columns counts the table's columns, its label column among them: at least the ${literal} options`,
        `"columns": ${literal + 1} for a table with a label column`,
      );
      continue;
    }
    const prop = columns ? "layout" : component.autoSubmit === true ? "autoSubmit" : null;
    if (prop === null) {
      continue;
    }
    // With no action of its own there is nothing to answer, and nothing is refused: a one-tap choice is then a plain
    // input and the buttons under columns are not drawn (a recipe used as it is for a card to read drops its pick's
    // action, DECISIONS 68).
    if (component.action === undefined) {
      continue;
    }
    if (component.variant === "multipleSelection") {
      ctx.fail(
        at(prop),
        columns
          ? "a button under each column answers one pick; a multi-pick keeps its footer"
          : "a multi-pick keeps its footer: the person picks several, then presses the action",
        columns
          ? "leave layout out for several picks; chooseLabel names the footer's button"
          : "leave autoSubmit out; chooseLabel names the footer's button",
      );
      continue;
    }
    if (hasAncestor(component.id, "FormFlow", byId, parents)) {
      ctx.fail(
        at(prop),
        "inside a FormFlow the form owns the submit",
        `leave ${columns ? "layout" : "autoSubmit"} out here and set the FormFlow's own autoSubmit`,
      );
      continue;
    }
    const other = all.find((candidate) => candidate.id !== component.id && answersThrough(candidate));
    if (other) {
      ctx.fail(
        at(prop),
        `a card with another input keeps the footer: a ${columns ? "press" : "tap"} would answer before "${other.id}" is set`,
        `leave ${columns ? "layout" : "autoSubmit"} out, or ask for the other input in a card of its own`,
      );
    }
  }
}

/** A choice system whose options are what it repeats: a ChoiceCards, and a deck that picks. */
function isChoiceSystem(component) {
  return (
    component.component === "ChoiceCards" ||
    (component.component === "CardStack" && component.choose !== undefined && component.choose !== false)
  );
}

/** The first component under `id` (itself excluded) that `test` accepts, or undefined. */
function findDescendant(id, test, byId, depth = 0) {
  const component = byId.get(id);
  if (!component || depth > LIMITS.maxDepth) {
    return undefined;
  }
  for (const ref of childReferences(component)) {
    const child = byId.get(ref.id);
    if (!child) {
      continue;
    }
    if (test(child)) {
      return child;
    }
    const deeper = findDescendant(ref.id, test, byId, depth + 1);
    if (deeper) {
      return deeper;
    }
  }
  return undefined;
}

/** What a card with a page may not sit inside, where a press on it already means something (DECISIONS 74). */
const PRESS_OWNERS = Object.freeze({
  choice: [
    "a card in a choice is one of its options: a press picks it, so it opens no page",
    "leave href out and put a Link to the page inside the option",
  ],
  flip: [
    "a card on a deck that turns over is turned by a press, so it opens no page",
    "leave href out and put a Link on the card's back",
  ],
  Button: [
    "a card inside a Button is the Button's press, so it opens no page",
    "leave href out, or draw the card beside the Button",
  ],
  SortableList: [
    "a card in a list to reorder is dragged, so it opens no page",
    "leave href out and put a Link to the page inside it",
  ],
  FormFlow: [
    "a card in a form opens no page: a press would leave the form half filled",
    "leave href out and put a Link to the page in the card",
  ],
});

/**
 * A card that opens its page (DECISIONS 74) is a display card about one
 * thing. Where a press on it already means something it is refused at its
 * `href`, with the way to write it: an option of a choice (a ChoiceCards'
 * rows, a deck that picks), whose press picks it; a card inside a Button, a
 * list to reorder or a form; and a card that holds an input, a choice or a
 * form, whose presses fill it in. A Link or a Button inside keeps its own
 * press and is allowed.
 */
function checkCardLinks(all, byId, parents, ctx) {
  for (const component of all) {
    if (component.component !== "Card" || component.href === undefined) {
      continue;
    }
    const at = pointer("components", component.index, "href");
    const owner = ["choice", "flip", "Button", "SortableList", "FormFlow"].find((kind) =>
      hasAncestorWhere(
        component.id,
        (parent) =>
          kind === "choice"
            ? isChoiceSystem(parent)
            : kind === "flip"
              ? parent.component === "CardStack" && parent.back !== undefined
              : parent.component === kind,
        byId,
        parents,
      ),
    );
    if (owner) {
      ctx.fail(at, ...PRESS_OWNERS[owner]);
      continue;
    }
    const input = findDescendant(
      component.id,
      (child) => answersThrough(child) || child.component === "FormFlow",
      byId,
    );
    if (input) {
      ctx.fail(
        at,
        `a card that holds an input opens no page: a press on it would leave "${input.id}" half filled`,
        "leave href out and put a Link to the page in the card",
      );
    }
  }
}

function hasAncestorWhere(id, test, byId, parents, depth = 0) {
  if (depth > LIMITS.maxDepth) {
    return false;
  }
  for (const parentId of parents.get(id) ?? []) {
    const parent = byId.get(parentId);
    if (parent && (test(parent) || hasAncestorWhere(parentId, test, byId, parents, depth + 1))) {
      return true;
    }
  }
  return false;
}

function hasAncestor(id, name, byId, parents) {
  return hasAncestorWhere(id, (parent) => parent.component === name, byId, parents);
}

// ── The data model ─────────────────────────────────────────────────────────

/**
 * Check a data model: a plain JSON object of at most `maxDataBytes`, with no
 * `__vault` key anywhere (a card may not seed what only the vault writes) and
 * no key that reaches `Object.prototype` when patched in.
 */
export function validateDataModel(data) {
  const errors = [];
  const fail = (path, message, hint) => {
    if (errors.length < MAX_ERRORS) {
      errors.push(hint ? { path, message, hint } : { path, message });
    }
  };
  if (!isPlainObject(data)) {
    fail(pointer("data"), "the data model is a plain object");
    return { ok: false, errors };
  }
  let bytes;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(data)).length;
  } catch {
    fail(pointer("data"), "the data model must be plain JSON");
    return { ok: false, errors };
  }
  if (bytes > LIMITS.maxDataBytes) {
    fail(pointer("data"), `the data model is ${bytes} bytes; at most ${LIMITS.maxDataBytes}`);
  }
  const walk = (value, at, depth) => {
    if (errors.length >= MAX_ERRORS) {
      return;
    }
    if (depth > DATA_MAX_DEPTH) {
      fail(at, `data nests at most ${DATA_MAX_DEPTH} deep`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, at + pointer(i), depth + 1));
      return;
    }
    if (value !== null && typeof value === "object") {
      if (!isPlainObject(value)) {
        fail(at, "the data model holds plain objects only");
        return;
      }
      for (const key of Object.keys(value)) {
        if (key === "__vault") {
          fail(at + pointer(key), "the data model may not seed __vault", "only a VaultField capture writes there");
          continue;
        }
        if (PROTOTYPE_KEYS.has(key)) {
          fail(at + pointer(key), `${key} is not a data key`);
          continue;
        }
        walk(value[key], at + pointer(key), depth + 1);
      }
    }
  };
  walk(data, pointer("data"), 0);
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

// ── Rendered node count ────────────────────────────────────────────────────

/**
 * The one reading of a binding path, against `data`, a relative path against `scope` (a template item's pointer): the
 * canon's checks, the door (`ui-cards/spec-fields.ts`) and the media walk read paths by it, and the browser's engine
 * reads every path the canon takes the same way (pinned by the parity tests beside each reader).
 *
 * @param {string} path
 * @param {unknown} data
 * @param {string} scope
 * @returns {unknown}
 */
export function resolveBindingPath(path, data, scope) {
  return resolvePath(path, data, scope);
}

/** Resolve a JSON pointer against `data`, relative pointers against `scope`. */
function resolvePath(path, data, scope) {
  const absolute = path.startsWith("/") ? path : `${scope}/${path}`;
  let current = data;
  for (const rawSegment of absolute.split("/").slice(1)) {
    if (rawSegment === "" && absolute === "/") {
      return data;
    }
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      current = LIST_INDEX.test(segment) ? current[Number(segment)] : undefined;
    } else {
      current = Object.prototype.hasOwnProperty.call(current, segment) ? current[segment] : undefined;
    }
  }
  return current;
}

/**
 * How many nodes a card draws once its templates are expanded against
 * `data`: each component once, and a template's component once per item of
 * the bound list, nested templates multiplying. A list is counted up to its
 * cap (`listCap`: `maxListItems`, a ChoiceCards' rows and detail at its
 * options' cap), the rule `checkBoundLists` holds the data to, so for a card
 * the gate accepted this is what it draws. Counting stops as soon as the total
 * passes `maxRenderedNodes`, so a bomb costs no more than the cap; a result
 * above the cap means "too many", not an exact figure.
 */
export function countRenderedNodes(card, data) {
  return renderedNodes(card, data);
}

/**
 * `countRenderedNodes`'s walk, telling `onList` each list a component is repeated over as it expands it: the list's
 * pointer into the data and how many of its items are drawn. `checkRenderedNodes` reads it to find the list to cut.
 */
function renderedNodes(card, data, onList) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const byId = new Map();
  for (const component of components) {
    if (isPlainObject(component) && typeof component.id === "string") {
      byId.set(component.id, component);
    }
  }
  const model = isPlainObject(data) ? data : {};
  let total = 0;
  const over = () => total > LIMITS.maxRenderedNodes;
  const count = (id, scope, depth, trail) => {
    const component = byId.get(id);
    if (!component || depth > LIMITS.maxDepth || trail.has(id) || over()) {
      return;
    }
    total += 1;
    const next = new Set(trail);
    next.add(id);
    if (typeof component.child === "string") {
      count(component.child, scope, depth + 1, next);
    }
    if (Array.isArray(component.children)) {
      for (const child of component.children) {
        if (typeof child === "string") {
          count(child, scope, depth + 1, next);
        }
      }
    }
    // A template child, a choice's row detail (DECISIONS 67) and a deck's backs (DECISIONS 88), each drawn once per item
    // of its list, up to the list's cap (`listCap`, the rule `checkBoundLists` holds the data to: a ChoiceCards' rows at
    // its options' cap).
    for (const prop of ["children", "detail", "back"]) {
      const template = isPlainObject(component[prop]) ? component[prop] : null;
      if (!template || typeof template.componentId !== "string" || typeof template.path !== "string") {
        continue;
      }
      const list = resolvePath(template.path, model, scope);
      if (Array.isArray(list)) {
        const listPath = template.path.startsWith("/") ? template.path : `${scope}/${template.path}`;
        const items = Math.min(list.length, listCap(component.component, prop) ?? LIMITS.maxListItems);
        onList?.(listPath, items);
        for (let i = 0; i < items && !over(); i += 1) {
          count(template.componentId, `${listPath}/${i}`, depth + 1, next);
        }
      }
    }
    if (Array.isArray(component.tabs)) {
      for (const tab of component.tabs) {
        if (isPlainObject(tab) && typeof tab.child === "string") {
          count(tab.child, scope, depth + 1, next);
        }
      }
    }
    // A Table's rows (DECISIONS 86), a Chart's points & compare (DECISIONS 92; D-1204), a Flow's nodes & edges,
    // a Timeline's rows & milestones, and an OrgChart's recursive nodes (D-1204) all count toward maxRenderedNodes.
    if (component.component === "Table" || component.component === "Chart") {
      for (const prop of component.component === "Table" ? ["rows"] : ["points", "compare"]) {
        const list = isBinding(component[prop]) ? resolvePath(component[prop].path, model, scope) : component[prop];
        if (Array.isArray(list)) {
          total += Math.min(list.length, listCap(component.component, prop, component));
        }
      }
    } else if (component.component === "Flow") {
      for (const prop of ["nodes", "edges"]) {
        const list = isBinding(component[prop]) ? resolvePath(component[prop].path, model, scope) : component[prop];
        if (Array.isArray(list)) {
          total += Math.min(list.length, listCap("Flow", prop, component));
        }
      }
    } else if (component.component === "Timeline") {
      for (const prop of ["rows", "milestones"]) {
        const list = isBinding(component[prop]) ? resolvePath(component[prop].path, model, scope) : component[prop];
        if (Array.isArray(list)) {
          total += Math.min(list.length, listCap("Timeline", prop, component));
        }
      }
    } else if (component.component === "OrgChart") {
      const rootNode = isBinding(component.root) ? resolvePath(component.root.path, model, scope) : component.root;
      if (isPlainObject(rootNode)) {
        const seenNodes = new WeakSet();
        let orgCount = 0;
        const walkOrg = (node, nodeDepth) => {
          if (
            !isPlainObject(node) ||
            nodeDepth > ORG_CHART_MAX_DEPTH ||
            orgCount >= ORG_CHART_MAX_NODES ||
            seenNodes.has(node) ||
            over()
          ) {
            return;
          }
          seenNodes.add(node);
          orgCount += 1;
          total += 1;
          if (Array.isArray(node.children)) {
            for (const child of node.children) {
              if (orgCount >= ORG_CHART_MAX_NODES || over()) {
                break;
              }
              walkOrg(child, nodeDepth + 1);
            }
          }
        };
        walkOrg(rootNode, 1);
      }
    }
  };
  count("root", "", 1, new Set());
  return total;
}

// ── Lists against their caps ───────────────────────────────────────────────

/**
 * What to do with more than a component takes, by component, said by every
 * refusal of a list over its cap, whether the list is written in the card or
 * bound to the data, at `ui_show`, at `ui_update` and in a recipe's fill, so
 * the rule reads the same however the list came. ChoiceCards' alternatives
 * are the operator's: steering round 32 (private-repo/1p/plans/ui-cards/),
 * where Opus bound a 17-item packing list to one, five items were never drawn
 * and nothing said so.
 *
 * Built in a thunk marked pure, as LIST_WALK_VISITS and ROUTE_END_FIELDS are:
 * the validator's alone, and the UI's bundler keeps any top-level value whose
 * initialiser reads a property (here LIMITS), used or not, so written plainly
 * they rode in the cards chunk unread (about 500 B gzip, lane cards-chart).
 */
const LIST_CAP_HINTS = /* @__PURE__ */ (() =>
  Object.freeze({
    ChoiceCards: `show them another way: a list of rows with a tick each (a ChoicePicker with "displayStyle": "checkbox" takes up to ${LIMITS.maxListItems}), sections (a heading per group with its rows under it), or a pick split by group (a ChoiceCards per day or kind, each of at most ${MAX_CHOICE_CARDS})`,
    ChoicePicker: "split them by group: a ChoicePicker under each heading",
    // A list of files, past FILE_CHIPS_MAX.
    "ChoicePicker.files": "zip the files into one, or offer them across two cards",
    Segmented: `use a ChoicePicker, which takes up to ${LIMITS.maxListItems} options`,
    Stepper: `group the steps into phases, at most ${MAX_STEPS}, or show them as a List of rows`,
    FactList: "split the facts by group: a FactList under each heading",
    Tabs: "fold the rest into fewer tabs, or show the views as sections (a heading each) instead of tabs",
    // A Table's two caps (DECISIONS 86), by prop: a refusal, never a cut.
    "Table.rows":
      "split the rows by group, a Table under each heading (a month, a division), or show the ones that matter and say in the summary how many more there are",
    "Table.columns": "keep the columns that decide and leave the rest out, or split the table in two under headings",
    // A Chart's points & series (DECISIONS 92; D-1204), by the kind whose cap was passed.
    "Chart.bar": "keep the bars that matter and sum the rest into one, or show every row in a Table",
    "Chart.line": "take a coarser step (a week a point rather than a day), or split the series into two charts",
    "Chart.groupedBar": "keep at most 8 categories, or show every row in a Table",
    "Chart.stackedBar": "keep at most 12 categories, or show every row in a Table",
    "Chart.sparkline": "downsample to at most 30 points, or use a line chart",
    "Chart.series": "keep 2 to 4 series on groupedBar or 2 to 5 on stackedBar",
    // Flow and Timeline caps (T-1204 / D-1204).
    "Flow.nodes": "group into at most 16 stages, split into phases with Tabs, or use sections",
    "Flow.edges": "keep at most 28 links; simplify or split the flow across Tabs",
    "Timeline.rows": "group into at most 24 rows, or split phases across Tabs",
    "Timeline.milestones": "keep at most 8 schedule milestones; put per-task milestones as rows with milestone: true",
  }))();

/** A list a component repeats one component over (a template child), with no hint of its own above. */
const TEMPLATE_LIST_HINT =
  "show the ones that matter and say in the summary how many more there are, or split them by group under headings";

/** Any other capped list. */
const LIST_HINT = "split it by group, one under each heading";

/**
 * Past this many visits the walk stops: a card it has not finished by then
 * draws twenty-five times `maxRenderedNodes`, a structure bomb, and the data
 * cap keeps a real card far below it.
 */
const LIST_WALK_VISITS = /* @__PURE__ */ (() => LIMITS.maxRenderedNodes * 25)();

/**
 * The most items `name`'s `prop` takes, the one cap every reader of that list
 * holds to: a capped object prop's `max` (ChoiceCards.options, Stepper.steps,
 * FactList.facts, Segmented.options, ...), and for a template child
 * (`{ componentId, path }`) `maxListItems`, except a ChoiceCards' row template
 * and row detail, which draw one per option and so take what its options
 * take, and a Chart's points, which take what its kind takes
 * (`CHART_MAX_POINTS`, read off `component`). Undefined for a prop that reads
 * no capped list.
 */
function listCap(name, prop, component) {
  const spec = Object.prototype.hasOwnProperty.call(COMPONENTS, name) ? COMPONENTS[name].props[prop] : undefined;
  if (!spec) {
    return undefined;
  }
  if (spec.kind === "children") {
    return name === "ChoiceCards" ? COMPONENTS.ChoiceCards.props.options.max : LIMITS.maxListItems;
  }
  if (name === "Chart" && prop === "points" && CHART_KINDS.includes(component?.kind)) {
    return CHART_MAX_POINTS[component.kind];
  }
  if (
    name === "Chart" &&
    prop === "series" &&
    Object.prototype.hasOwnProperty.call(CHART_MAX_SERIES, component?.kind)
  ) {
    return CHART_MAX_SERIES[component.kind];
  }
  if (isFileChips(name, component) && (prop === "options" || prop === "value")) {
    return FILE_CHIPS_MAX;
  }
  return spec.kind === "object" && typeof spec.max === "number" ? spec.max : undefined;
}

/** A ChoicePicker that draws files (`checkFileChips`). */
function isFileChips(name, component) {
  return name === "ChoicePicker" && component?.displayStyle === "files";
}

/** How many items a list for `name`'s `prop` holds: a list's length, or a KeyValueField value's keys. */
function listSize(name, prop, value) {
  if (Array.isArray(value)) {
    return value.length;
  }
  return name === "KeyValueField" && prop === "value" && isPlainObject(value) ? Object.keys(value).length : undefined;
}

function listCapHint(name, prop, component) {
  if (name === "Chart") {
    if (prop === "series") {
      return LIST_CAP_HINTS["Chart.series"];
    }
    return LIST_CAP_HINTS[`Chart.${component?.kind}`] ?? LIST_CAP_HINTS["Chart.line"];
  }
  if (isFileChips(name, component)) {
    return LIST_CAP_HINTS["ChoicePicker.files"];
  }
  if (Object.prototype.hasOwnProperty.call(LIST_CAP_HINTS, `${name}.${prop}`)) {
    return LIST_CAP_HINTS[`${name}.${prop}`];
  }
  if (Object.prototype.hasOwnProperty.call(LIST_CAP_HINTS, name)) {
    return LIST_CAP_HINTS[name];
  }
  return COMPONENTS[name]?.props[prop]?.kind === "children" ? TEMPLATE_LIST_HINT : LIST_HINT;
}

/** The hint for a written list over its cap, or undefined when `value` is not one. */
function literalListHint(name, prop, value) {
  const cap = listCap(name, prop);
  const size = listSize(name, prop, value);
  return cap !== undefined && size !== undefined && size > cap ? listCapHint(name, prop) : undefined;
}

/**
 * Check every list a card reads from its data against the most the component
 * reading it takes (`listCap`): a capped prop bound to the data
 * (`"options": { "path": "/items" }`) and a list a component is repeated over
 * (`"children": { "componentId": "row", "path": "/items" }`), each read where
 * the card draws it, a list under a template item once per item. The canon's
 * caps were held only for a list written in the card; a bound one passed and
 * the view drew what it could, so a list past the cap lost its tail without a
 * word (steering round 32: 5 of 17 packing items). Now it is refused, at a
 * JSON pointer into the data (`/data/items`), with the count, the cap and what
 * to do instead; each list once, at its first reader. A Table's rows in the
 * data are also held to the shape it draws, as written rows are (DECISIONS
 * 86): a record per row, a cell under a column's key one it draws, and every
 * column's key carried by some row; a Chart's points to its kind's cap and the point it draws (DECISIONS 92). A
 * question's reveal is held to its options where either is in the data, and each card of a deck that is marked to a
 * value of its own, the key its mark is written under (DECISIONS 88). `validateCardStructure` runs it when the
 * input carries data, and `ui_show`, `ui_update` and a recipe's fill run it on
 * the data they are given. At most eight errors; never throws.
 *
 * @param {unknown} card
 * @param {unknown} data
 * @returns {{ ok: true } | { ok: false, errors: Array<{ path: string, message: string, hint: string }> }}
 */
export function checkBoundLists(card, data) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const byId = new Map();
  for (const component of components) {
    if (isPlainObject(component) && typeof component.id === "string" && !byId.has(component.id)) {
      byId.set(component.id, component);
    }
  }
  const model = isPlainObject(data) ? data : {};
  const errors = [];
  const refused = new Set();
  let visits = 0;
  const refuse = (name, prop, listPointer, cap, count, component) => {
    if (refused.has(listPointer) || errors.length >= MAX_ERRORS) {
      return;
    }
    refused.add(listPointer);
    const what =
      COMPONENTS[name].props[prop].kind === "children"
        ? `a ${name} repeats a component for`
        : name === "Chart" && prop !== "series" && CHART_KINDS.includes(component.kind)
          ? `a ${component.kind} Chart draws`
          : `a ${name}.${prop} takes`;
    errors.push({
      path: `/data${listPointer}`,
      message: `at most ${cap} here, the most ${what} (got ${count})`,
      hint: listCapHint(name, prop, component),
    });
  };
  const visit = (id, scope, depth, trail) => {
    const component = byId.get(id);
    if (
      !component ||
      depth > LIMITS.maxDepth ||
      trail.has(id) ||
      visits >= LIST_WALK_VISITS ||
      errors.length >= MAX_ERRORS
    ) {
      return;
    }
    visits += 1;
    const name = component.component;
    if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(COMPONENTS, name)) {
      return;
    }
    const next = new Set(trail);
    next.add(id);
    // In the spec's prop order, so a ChoiceCards' options are read before its row template over the same list.
    for (const [prop, propSpec] of Object.entries(COMPONENTS[name].props)) {
      const value = component[prop];
      if (propSpec.kind === "child") {
        if (typeof value === "string") {
          visit(value, scope, depth + 1, next);
        }
      } else if (propSpec.kind === "children") {
        if (Array.isArray(value)) {
          for (const child of value) {
            if (typeof child === "string") {
              visit(child, scope, depth + 1, next);
            }
          }
        } else if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          const list = resolvePath(value.path, model, scope);
          if (!Array.isArray(list)) {
            continue;
          }
          const listPointer = value.path.startsWith("/") ? value.path : `${scope}/${value.path}`;
          const cap = listCap(name, prop);
          if (list.length > cap) {
            refuse(name, prop, listPointer, cap, list.length);
            continue;
          }
          for (let i = 0; i < list.length; i += 1) {
            visit(value.componentId, `${listPointer}/${i}`, depth + 1, next);
          }
        }
      } else if (isBinding(value)) {
        const cap = listCap(name, prop, component);
        const count = cap === undefined ? undefined : listSize(name, prop, resolvePath(value.path, model, scope));
        if (count !== undefined && count > cap) {
          refuse(name, prop, value.path.startsWith("/") ? value.path : `${scope}/${value.path}`, cap, count, component);
        }
      }
    }
    // A Table's rows in the data (DECISIONS 86): records under its columns' keys, each cell one it draws, as written
    // rows are held. The rows' count is the loop's above; a list refused there is not read again.
    if (name === "Table" && isBinding(component.rows) && Array.isArray(component.columns)) {
      const listPointer = component.rows.path.startsWith("/") ? component.rows.path : `${scope}/${component.rows.path}`;
      const rows = resolvePath(component.rows.path, model, scope);
      if (!refused.has(listPointer) && rows !== undefined && errors.length < MAX_ERRORS) {
        const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
        const columns = component.columns.filter((column) => isPlainObject(column) && typeof column.key === "string");
        if (!Array.isArray(rows)) {
          shape.fail(`/data${listPointer}`, "a Table's rows are a list of records, one per row", TABLE_ROWS_EXAMPLE);
        } else {
          checkTableRows(rows, columns, `/data${listPointer}`, shape, false);
        }
        if (shape.errors.length > 0) {
          refused.add(listPointer);
          errors.push({ ...shape.errors[0], hint: shape.errors[0].hint ?? TABLE_CELL_HINT });
        }
      }
    }
    // A question's reveal against its options (DECISIONS 88), where either is in the data.
    if (name === "ChoiceCards" && component.reveal !== undefined && errors.length < MAX_ERRORS) {
      const error = revealInData(component, scope, model, refused);
      if (error) {
        errors.push(error);
      }
    }
    // A deck that is marked card by card (DECISIONS 88): each card's value is the key its mark is written under.
    if (
      name === "CardStack" &&
      isPlainObject(component.back) &&
      isBinding(component.value) &&
      isPlainObject(component.children) &&
      errors.length < MAX_ERRORS
    ) {
      const error = deckKeysInData(component.children, scope, model, refused);
      if (error) {
        errors.push(error);
      }
    }
    // A Chart's lists in the data (DECISIONS 92; D-1204): points, compare, bindable series, and sparkline tone.
    if (name === "Chart" && CHART_KINDS.includes(component.kind) && errors.length < MAX_ERRORS) {
      const error = checkChartInData(component, scope, model, refused, components.indexOf(component));
      if (error) {
        errors.push(error);
      }
    }
    // An OrgChart's bound recursive tree in the data (T-1204 / D-1204).
    if (name === "OrgChart" && errors.length < MAX_ERRORS) {
      const error = checkOrgChartInData(component, scope, model, refused);
      if (error) {
        errors.push(error);
      }
    }
    // A Flow's nodes and edges in the data (T-1204 / D-1204).
    if (name === "Flow" && errors.length < MAX_ERRORS) {
      const error = checkFlowInData(component, scope, model, refused, components.indexOf(component));
      if (error) {
        errors.push(error);
      }
    }
    // A Timeline's rows, milestones and today coordinate in the data (T-1204 / D-1204).
    if (name === "Timeline" && errors.length < MAX_ERRORS) {
      const error = checkTimelineInData(component, scope, model, refused, components.indexOf(component));
      if (error) {
        errors.push(error);
      }
    }
    // A Meter's bound numeric bounds and optional paired omit in the data (T-1204 / D-1204).
    if (name === "Meter" && errors.length < MAX_ERRORS) {
      const error = checkMeterInData(component, scope, model, refused);
      if (error) {
        errors.push(error);
      }
    }
    // A list of files: the files offered, each named and offered once, and the kept list among them.
    if (isFileChips(name, component) && errors.length < MAX_ERRORS) {
      const error = fileChipsInData(component, scope, model, refused);
      if (error) {
        errors.push(error);
      }
    }
    // A tab's panel, as countRenderedNodes reads it.
    if (Array.isArray(component.tabs)) {
      for (const tab of component.tabs) {
        if (isPlainObject(tab) && typeof tab.child === "string") {
          visit(tab.child, scope, depth + 1, next);
        }
      }
    }
  };
  visit("root", "", 1, new Set());
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/**
 * One Chart component's bound data check (DECISIONS 92; D-1204): handles `bar`, `line` (including bindable `series`
 * and `compare` alignment), `groupedBar`, `stackedBar` (series length, non-negative/non-null/non-zero rows), and
 * `sparkline` (plain numbers or `{ label, value }` points, optional bound `tone`). Returns the first error, or
 * undefined.
 */
function checkChartInData(component, scope, model, refused, index) {
  const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
  const kind = component.kind;

  if (kind === "sparkline") {
    if (isBinding(component.points)) {
      const listPointer = dataPointer(component.points.path, scope);
      const list = resolvePath(component.points.path, model, scope);
      if (!refused.has(listPointer) && list !== undefined) {
        const at = `/data${listPointer}`;
        if (!Array.isArray(list)) {
          shape.fail(
            at,
            "sparkline points must be a list of numbers or { label, value } records",
            CHART_POINTS_EXAMPLE,
          );
          refused.add(listPointer);
          return shape.errors[0];
        }
        const checked = checkSparklinePoints(list, at, shape, false, (cap) =>
          shape.fail(
            at,
            `at most ${cap} here, the most a sparkline Chart draws (got ${list.length})`,
            listCapHint("Chart", "points", component),
          ),
        );
        if (checked === undefined) {
          refused.add(listPointer);
          return shape.errors[0];
        }
      }
    }
    if (isBinding(component.tone)) {
      const tonePointer = dataPointer(component.tone.path, scope);
      const toneVal = resolvePath(component.tone.path, model, scope);
      if (!refused.has(tonePointer) && toneVal !== undefined && !TONES.includes(toneVal)) {
        const hint = typeof toneVal === "string" ? nearest(toneVal, TONES) : null;
        refused.add(tonePointer);
        return {
          path: `/data${tonePointer}`,
          message: `tone must be one of ${TONES.join(", ")}`,
          ...(hint ? { hint: `did you mean ${hint}?` } : {}),
        };
      }
    }
    return undefined;
  }

  if (kind === "groupedBar" || kind === "stackedBar") {
    let seriesList = Array.isArray(component.series) ? component.series : undefined;
    let seriesPointer;
    if (isBinding(component.series)) {
      seriesPointer = dataPointer(component.series.path, scope);
      const rawSeries = resolvePath(component.series.path, model, scope);
      if (refused.has(seriesPointer)) {
        return undefined;
      }
      if (rawSeries !== undefined) {
        const checkedSeries = checkChartSeries(rawSeries, kind, `/data${seriesPointer}`, shape);
        if (checkedSeries === undefined) {
          refused.add(seriesPointer);
          return shape.errors[0];
        }
        seriesList = checkedSeries;
      }
    }
    let pointsList = Array.isArray(component.points) ? component.points : undefined;
    let pointsAt = `/components/${index}/points`;
    let pointsPointer;
    if (isBinding(component.points)) {
      pointsPointer = dataPointer(component.points.path, scope);
      const rawPoints = resolvePath(component.points.path, model, scope);
      if (refused.has(pointsPointer)) {
        return undefined;
      }
      if (rawPoints === undefined) {
        return undefined;
      }
      pointsAt = `/data${pointsPointer}`;
      if (!Array.isArray(rawPoints)) {
        shape.fail(pointsAt, `a ${kind} Chart's points must be a list of { label, values }`, CHART_MULTI_POINT_HINT);
        refused.add(pointsPointer);
        return shape.errors[0];
      }
      if (rawPoints.length === 0) {
        return undefined;
      }
      pointsList = rawPoints;
    }
    if (pointsList && pointsList.length > 0 && seriesList === undefined) {
      if (seriesPointer) {
        refused.add(seriesPointer);
        return {
          path: `/data${seriesPointer}`,
          message: `${kind} needs series names in the data`,
          hint: CHART_MULTI_SERIES_HINT,
        };
      }
      return undefined;
    }
    if (pointsList && (isBinding(component.points) || isBinding(component.series))) {
      const checkedPoints = checkMultiSeriesPoints(
        pointsList,
        kind,
        seriesList ? seriesList.length : null,
        pointsAt,
        shape,
        !isBinding(component.points),
        (cap) =>
          shape.fail(
            pointsAt,
            `at most ${cap} here, the most a ${kind} Chart draws (got ${pointsList.length})`,
            listCapHint("Chart", "points", component),
          ),
      );
      if (checkedPoints === undefined) {
        if (pointsPointer) {
          refused.add(pointsPointer);
        }
        return shape.errors[0];
      }
    }
    return undefined;
  }

  // Existing `bar` and `line` kinds (plus bound `series` on `line`+`compare`).
  if (kind === "line" && isBinding(component.series)) {
    const seriesPointer = dataPointer(component.series.path, scope);
    const rawSeries = resolvePath(component.series.path, model, scope);
    if (!refused.has(seriesPointer) && rawSeries !== undefined) {
      const checkedSeries = checkChartSeries(rawSeries, "line", `/data${seriesPointer}`, shape);
      if (checkedSeries === undefined) {
        refused.add(seriesPointer);
        return shape.errors[0];
      }
    }
  }
  const read = {};
  let bound = false;
  for (const prop of ["points", "compare"]) {
    const value = component[prop];
    if (!isBinding(value)) {
      read[prop] = Array.isArray(value) ? { list: value, at: `/components/${index}/${prop}` } : undefined;
      continue;
    }
    bound = true;
    const listPointer = dataPointer(value.path, scope);
    const list = resolvePath(value.path, model, scope);
    if (refused.has(listPointer) || list === undefined) {
      continue;
    }
    const at = `/data${listPointer}`;
    const propKind = prop === "points" ? kind : "line";
    const points = Array.isArray(list)
      ? checkChartPoints(
          list,
          propKind,
          at,
          shape,
          false,
          (cap) =>
            shape.fail(
              at,
              `at most ${cap} here, the most a ${propKind} Chart draws (got ${list.length})`,
              listCapHint("Chart", prop, component),
            ),
          prop,
        )
      : undefined;
    if (!Array.isArray(list)) {
      shape.fail(
        at,
        `a Chart's ${prop} are a list of { label, value }, ${prop === "points" ? "one per bar or per point of the line" : "the second line's points under the labels of points"}`,
        prop === "points" ? CHART_POINTS_EXAMPLE : CHART_COMPARE_EXAMPLE,
      );
    }
    if (points === undefined) {
      refused.add(listPointer);
      return { ...shape.errors[0], hint: shape.errors[0].hint ?? CHART_POINT_HINT };
    }
    read[prop] = { list: points, at, listPointer };
  }
  // An empty first series draws nothing and waits for its points; the second is held to them once they come.
  if (
    bound &&
    kind === "line" &&
    read.points?.list.length &&
    read.compare &&
    !alignChartCompare(read.points.list, read.compare.list, read.compare.at, shape)
  ) {
    if (read.compare.listPointer) {
      refused.add(read.compare.listPointer);
    }
    return shape.errors[0];
  }
  return undefined;
}

/** One OrgChart component's bound `root` check in the data (T-1204 / D-1204). */
function checkOrgChartInData(component, scope, model, refused) {
  if (!isBinding(component.root)) {
    return undefined;
  }
  const rootPointer = dataPointer(component.root.path, scope);
  if (refused.has(rootPointer)) {
    return undefined;
  }
  const raw = resolvePath(component.root.path, model, scope);
  if (raw === undefined) {
    return undefined;
  }
  const at = `/data${rootPointer}`;
  const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
  const checked = checkOrgChartNode(raw, at, shape, false, 1, { count: 0, rootAt: at });
  if (checked === undefined) {
    refused.add(rootPointer);
    return shape.errors[0];
  }
  return undefined;
}

/** One Flow component's bound/mixed `nodes` and `edges` check in the data (T-1204 / D-1204). */
function checkFlowInData(component, scope, model, refused, index) {
  const nodesBound = isBinding(component.nodes);
  const edgesBound = isBinding(component.edges);
  if (!nodesBound && !edgesBound) {
    return undefined;
  }
  const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
  let nodes = Array.isArray(component.nodes) ? component.nodes : undefined;
  let nodesPointer;
  if (nodesBound) {
    nodesPointer = dataPointer(component.nodes.path, scope);
    if (refused.has(nodesPointer)) {
      return undefined;
    }
    const rawNodes = resolvePath(component.nodes.path, model, scope);
    if (rawNodes !== undefined) {
      const at = `/data${nodesPointer}`;
      if (!Array.isArray(rawNodes)) {
        shape.fail(at, "a Flow's nodes must be a list of { id, label }", FLOW_NODES_EXAMPLE);
        refused.add(nodesPointer);
        return shape.errors[0];
      }
      const checkedNodes = checkFlowNodes(rawNodes, at, shape, false, (cap) =>
        shape.fail(
          at,
          `at most ${cap} here, the most a Flow.nodes takes (got ${rawNodes.length})`,
          LIST_CAP_HINTS["Flow.nodes"],
        ),
      );
      if (checkedNodes === undefined) {
        refused.add(nodesPointer);
        return shape.errors[0];
      }
      nodes = checkedNodes;
    }
  }
  const nodeIds = Array.isArray(nodes)
    ? new Set(nodes.filter((n) => isPlainObject(n) && typeof n.id === "string").map((n) => n.id))
    : null;

  let edges = Array.isArray(component.edges) ? component.edges : undefined;
  let edgesAt = `/components/${index}/edges`;
  let edgesPointer;
  if (edgesBound) {
    edgesPointer = dataPointer(component.edges.path, scope);
    if (refused.has(edgesPointer)) {
      return undefined;
    }
    const rawEdges = resolvePath(component.edges.path, model, scope);
    if (rawEdges !== undefined) {
      edgesAt = `/data${edgesPointer}`;
      if (!Array.isArray(rawEdges)) {
        shape.fail(edgesAt, "a Flow's edges must be a list of { from, to }", FLOW_EDGES_EXAMPLE);
        refused.add(edgesPointer);
        return shape.errors[0];
      }
      edges = rawEdges;
    }
  }
  if (Array.isArray(edges)) {
    const checkedEdges = checkFlowEdges(edges, nodeIds, edgesAt, shape, !edgesBound, (cap) =>
      shape.fail(
        edgesAt,
        `at most ${cap} here, the most a Flow.edges takes (got ${edges.length})`,
        LIST_CAP_HINTS["Flow.edges"],
      ),
    );
    if (checkedEdges === undefined) {
      if (edgesPointer) {
        refused.add(edgesPointer);
      }
      return shape.errors[0];
    }
  }
  return undefined;
}

/** One Timeline component's bound/mixed `rows`, `milestones` and `today` check in the data (T-1204 / D-1204). */
function checkTimelineInData(component, scope, model, refused, index) {
  const rowsBound = isBinding(component.rows);
  const msBound = isBinding(component.milestones);
  const todayBound = isBinding(component.today);
  if (!rowsBound && !msBound && !todayBound) {
    return undefined;
  }
  const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
  const state = { mode: null };

  // Seed coordinate mode from literal props first when mixed with bound props.
  if (!rowsBound && Array.isArray(component.rows)) {
    for (const row of component.rows) {
      const parsed = isPlainObject(row) ? parseTimelineCoord(row.start, false) : null;
      if (parsed) {
        state.mode = parsed.mode;
        break;
      }
    }
  }
  if (state.mode === null && !msBound && Array.isArray(component.milestones)) {
    for (const ms of component.milestones) {
      const parsed = isPlainObject(ms) ? parseTimelineCoord(ms.at, false) : null;
      if (parsed) {
        state.mode = parsed.mode;
        break;
      }
    }
  }
  if (state.mode === null && !todayBound && typeof component.today === "string") {
    const parsed = parseTimelineCoord(component.today, true);
    if (parsed) {
      state.mode = parsed.mode;
    }
  }

  if (rowsBound) {
    const rowsPointer = dataPointer(component.rows.path, scope);
    if (!refused.has(rowsPointer)) {
      const rawRows = resolvePath(component.rows.path, model, scope);
      if (rawRows !== undefined) {
        const at = `/data${rowsPointer}`;
        if (!Array.isArray(rawRows)) {
          shape.fail(at, "a Timeline's rows must be a list of { label, start, end? }", TIMELINE_ROWS_EXAMPLE);
          refused.add(rowsPointer);
          return shape.errors[0];
        }
        const checked = checkTimelineRows(rawRows, at, shape, false, state, (cap) =>
          shape.fail(
            at,
            `at most ${cap} here, the most a Timeline.rows takes (got ${rawRows.length})`,
            LIST_CAP_HINTS["Timeline.rows"],
          ),
        );
        if (checked === undefined) {
          refused.add(rowsPointer);
          return shape.errors[0];
        }
      }
    }
  }

  if (msBound) {
    const msPointer = dataPointer(component.milestones.path, scope);
    if (!refused.has(msPointer)) {
      const rawMs = resolvePath(component.milestones.path, model, scope);
      if (rawMs !== undefined) {
        const at = `/data${msPointer}`;
        if (!Array.isArray(rawMs)) {
          shape.fail(at, "a Timeline's milestones must be a list of { label, at }", TIMELINE_MILESTONES_EXAMPLE);
          refused.add(msPointer);
          return shape.errors[0];
        }
        const checked = checkTimelineMilestones(rawMs, at, shape, false, state, (cap) =>
          shape.fail(
            at,
            `at most ${cap} here, the most a Timeline.milestones takes (got ${rawMs.length})`,
            LIST_CAP_HINTS["Timeline.milestones"],
          ),
        );
        if (checked === undefined) {
          refused.add(msPointer);
          return shape.errors[0];
        }
      }
    }
  } else if (Array.isArray(component.milestones) && state.mode !== null) {
    const checked = checkTimelineMilestones(
      component.milestones,
      `/components/${index}/milestones`,
      shape,
      true,
      state,
      () => {},
    );
    if (checked === undefined) {
      return shape.errors[0];
    }
  }

  if (todayBound) {
    const todayPointer = dataPointer(component.today.path, scope);
    if (!refused.has(todayPointer)) {
      const rawToday = resolvePath(component.today.path, model, scope);
      if (rawToday !== undefined) {
        const at = `/data${todayPointer}`;
        if (!checkTimelineCoord(rawToday, at, shape, state, true)) {
          refused.add(todayPointer);
          return shape.errors[0];
        }
      }
    }
  } else if (typeof component.today === "string" && state.mode !== null) {
    if (!checkTimelineCoord(component.today, `/components/${index}/today`, shape, state, true)) {
      return shape.errors[0];
    }
  }

  return undefined;
}

/** One Meter component's bound data check (T-1204 / D-1204): optional paired omit, value >= 0, max > 0, target > 0, value > max allowed. */
function checkMeterInData(component, scope, model, refused) {
  const valueBound = isBinding(component.value);
  const maxBound = isBinding(component.max);
  const targetBound = isBinding(component.target);
  const toneBound = isBinding(component.tone);
  if (!valueBound && !maxBound && !targetBound && !toneBound) {
    return undefined;
  }
  const valuePtr = valueBound ? dataPointer(component.value.path, scope) : null;
  const maxPtr = maxBound ? dataPointer(component.max.path, scope) : null;
  const value = valueBound ? resolvePath(component.value.path, model, scope) : component.value;
  const max = maxBound ? resolvePath(component.max.path, model, scope) : component.max;

  // Optional paired omit in repeated tiles: when both value and max resolve to undefined, this tile has no meter.
  if (value === undefined && max === undefined) {
    return undefined;
  }
  if (value === undefined && valuePtr && !refused.has(valuePtr)) {
    refused.add(valuePtr);
    return {
      path: `/data${valuePtr}`,
      message: "a Meter needs both value and max",
      hint: "a Meter needs both value and max",
    };
  }
  if (max === undefined && maxPtr && !refused.has(maxPtr)) {
    refused.add(maxPtr);
    return {
      path: `/data${maxPtr}`,
      message: "a Meter needs both value and max",
      hint: "a Meter needs both value and max",
    };
  }
  if (valueBound && valuePtr && !refused.has(valuePtr)) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      refused.add(valuePtr);
      return { path: `/data${valuePtr}`, message: "a Meter value is a number", hint: PROP_HINTS["Meter.value"] };
    }
    if (value < 0) {
      refused.add(valuePtr);
      return {
        path: `/data${valuePtr}`,
        message: `a Meter value is 0 or more (got ${value})`,
        hint: "a Meter value is 0 or more; show negative changes in a Badge or Chart",
      };
    }
  }
  if (maxBound && maxPtr && !refused.has(maxPtr)) {
    if (typeof max !== "number" || !Number.isFinite(max)) {
      refused.add(maxPtr);
      return { path: `/data${maxPtr}`, message: "a Meter max is a number", hint: PROP_HINTS["Meter.max"] };
    }
    if (max <= 0) {
      refused.add(maxPtr);
      return {
        path: `/data${maxPtr}`,
        message: `Meter max must be greater than 0 (got ${max})`,
        hint: PROP_HINTS["Meter.max"],
      };
    }
  }
  if (targetBound) {
    const targetPtr = dataPointer(component.target.path, scope);
    const target = resolvePath(component.target.path, model, scope);
    if (!refused.has(targetPtr) && target !== undefined) {
      if (typeof target !== "number" || !Number.isFinite(target) || target <= 0) {
        refused.add(targetPtr);
        return { path: `/data${targetPtr}`, message: `Meter target must be greater than 0 (got ${String(target)})` };
      }
    }
  }
  if (toneBound) {
    const tonePtr = dataPointer(component.tone.path, scope);
    const toneVal = resolvePath(component.tone.path, model, scope);
    if (!refused.has(tonePtr) && toneVal !== undefined && !TONES.includes(toneVal)) {
      const hint = typeof toneVal === "string" ? nearest(toneVal, TONES) : null;
      refused.add(tonePtr);
      return {
        path: `/data${tonePtr}`,
        message: `tone must be one of ${TONES.join(", ")}`,
        ...(hint ? { hint: `did you mean ${hint}?` } : {}),
      };
    }
  }
  return undefined;
}

/** Walk a card from `root` with template scopes and run `check` on every component named `targetName`. */
function walkComponentData(card, data, targetName, check) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const byId = new Map();
  const indexById = new Map();
  for (const [i, component] of components.entries()) {
    if (isPlainObject(component) && typeof component.id === "string" && !byId.has(component.id)) {
      byId.set(component.id, component);
      indexById.set(component.id, i);
    }
  }
  const model = isPlainObject(data) ? data : {};
  const errors = [];
  const refused = new Set();
  let visits = 0;
  const visit = (id, scope, depth, trail) => {
    const component = byId.get(id);
    if (
      !component ||
      depth > LIMITS.maxDepth ||
      trail.has(id) ||
      visits >= LIST_WALK_VISITS ||
      errors.length >= MAX_ERRORS
    ) {
      return;
    }
    visits += 1;
    const name = component.component;
    if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(COMPONENTS, name)) {
      return;
    }
    const next = new Set(trail);
    next.add(id);
    if (name === targetName) {
      const error = check(component, scope, model, refused, indexById.get(id) ?? 0);
      if (error) {
        errors.push(error);
      }
    }
    for (const [prop, propSpec] of Object.entries(COMPONENTS[name].props)) {
      const value = component[prop];
      if (propSpec.kind === "child") {
        if (typeof value === "string") {
          visit(value, scope, depth + 1, next);
        }
      } else if (propSpec.kind === "children") {
        if (Array.isArray(value)) {
          for (const child of value) {
            if (typeof child === "string") {
              visit(child, scope, depth + 1, next);
            }
          }
        } else if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          const list = resolvePath(value.path, model, scope);
          if (!Array.isArray(list)) {
            continue;
          }
          const listPointer = dataPointer(value.path, scope);
          const cap = listCap(name, prop) ?? LIMITS.maxListItems;
          const items = Math.min(list.length, cap);
          for (let i = 0; i < items; i += 1) {
            visit(value.componentId, `${listPointer}/${i}`, depth + 1, next);
          }
        }
      }
    }
    if (Array.isArray(component.tabs)) {
      for (const tab of component.tabs) {
        if (isPlainObject(tab) && typeof tab.child === "string") {
          visit(tab.child, scope, depth + 1, next);
        }
      }
    }
  };
  visit("root", "", 1, new Set());
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/** Validate all bound `OrgChart` trees in `card` against `data` (also invoked by `checkBoundLists`). */
export function orgChartInData(card, data) {
  return walkComponentData(card, data, "OrgChart", checkOrgChartInData);
}

/** Validate all bound/mixed `Flow` diagrams in `card` against `data` (also invoked by `checkBoundLists`). */
export function flowInData(card, data) {
  return walkComponentData(card, data, "Flow", checkFlowInData);
}

/** Validate all bound/mixed `Chart` components in `card` against `data` (also invoked by `checkBoundLists`). */
export function chartInData(card, data) {
  return walkComponentData(card, data, "Chart", (component, scope, model, refused, index) =>
    CHART_KINDS.includes(component.kind) ? checkChartInData(component, scope, model, refused, index) : undefined,
  );
}

/** Validate all bound/mixed `Timeline` components in `card` against `data` (also invoked by `checkBoundLists`). */
export function timelineInData(card, data) {
  return walkComponentData(card, data, "Timeline", checkTimelineInData);
}

/** Validate all bound `Meter` components in `card` against `data` (also invoked by `checkBoundLists`). */
export function meterInData(card, data) {
  return walkComponentData(card, data, "Meter", checkMeterInData);
}

/** A binding's pointer into the data, a relative one under the template item it is read for. */
function dataPointer(path, scope) {
  return path.startsWith("/") ? path : `${scope}/${path}`;
}

/**
 * A list of files where it sits in the data (`checkFileChips`): bound files are there, each an option as a written
 * one is and, past that, named and offered once (`fileListProblem`); the kept list is there, a list of the offered
 * paths, each once. What the person keeps is all a press can carry, so a kept path that is not offered would hold
 * the card unanswerable, and a file left out of the data would be one the person never saw. A list already refused
 * for its count is not read again. Returns the first error, or undefined.
 */
function fileChipsInData(component, scope, model, refused) {
  let options = component.options;
  if (isBinding(component.options)) {
    const at = dataPointer(component.options.path, scope);
    if (refused.has(at)) {
      return undefined;
    }
    options = resolvePath(component.options.path, model, scope);
    if (options === undefined) {
      return { path: `/data${at}`, message: "the files offered are not in the data", hint: FILE_CHIPS_EXAMPLE };
    }
    const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
    // None is a list of files too: an email with nothing attached offers none, and the chat draws no row for it.
    const read = checkOptionList(options, `/data${at}`, shape, FILE_CHIPS_MAX, 0, true);
    const problem = read ? fileListProblem(read) : undefined;
    if (!read || problem) {
      refused.add(at);
      return read
        ? {
            path: `/data${at}${pointer(problem.index, problem.key)}`,
            message: problem.message,
            hint: FILE_CHIPS_EXAMPLE,
          }
        : { ...shape.errors[0], hint: shape.errors[0]?.hint ?? FILE_CHIPS_EXAMPLE };
    }
  }
  if (!Array.isArray(options) || !isBinding(component.value)) {
    return undefined;
  }
  const offered = options.map((option) => option.value);
  const keptAt = dataPointer(component.value.path, scope);
  if (refused.has(keptAt)) {
    return undefined;
  }
  const kept = resolvePath(component.value.path, model, scope);
  const hint = `the kept list holds the offered paths, each once: ${offered.map((value) => JSON.stringify(value)).join(", ")}`;
  if (!Array.isArray(kept)) {
    return { path: `/data${keptAt}`, message: "the kept list is a list of the files' paths, every one to start", hint };
  }
  for (const [index, item] of kept.entries()) {
    if (typeof item !== "string" || !offered.includes(item)) {
      return {
        path: `/data${keptAt}${pointer(index)}`,
        message:
          typeof item === "string" ? `"${item}" is not one of the files offered` : "a kept file is one file's path",
        hint,
      };
    }
    if (kept.indexOf(item) !== index) {
      return { path: `/data${keptAt}${pointer(index)}`, message: `"${item}" is kept twice`, hint };
    }
  }
  return undefined;
}

/**
 * A list of files starts with every file kept (`checkFileChips`): the person takes files off the list the agent
 * offered, so a ChoicePicker with `displayStyle: "files"` whose `value` binds an absolute path holds there every
 * offered path in the data it is shown with; a file left out would be counted as taken off by someone who never saw
 * it. `validateCardStructure` runs it on the data it is given and the door on the data `ui_show` is given; once shown,
 * the kept list is the person's, so `checkBoundLists` holds it only to the offered paths. At most eight errors; never
 * throws.
 *
 * @param {unknown} card
 * @param {unknown} data
 * @returns {{ ok: true } | { ok: false, errors: Array<{ path: string, message: string, hint: string }> }}
 */
export function checkFilesStartKept(card, data) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const model = isPlainObject(data) ? data : {};
  const errors = [];
  for (const component of components) {
    if (errors.length >= MAX_ERRORS) {
      break;
    }
    if (
      !isPlainObject(component) ||
      !isFileChips(component.component, component) ||
      !isBinding(component.value) ||
      !component.value.path.startsWith("/")
    ) {
      continue;
    }
    const options = isBinding(component.options) ? resolvePath(component.options.path, model, "") : component.options;
    const kept = resolvePath(component.value.path, model, "");
    if (!Array.isArray(options) || !Array.isArray(kept)) {
      continue;
    }
    const offered = options.filter(isPlainObject).map((option) => option.value);
    const missing = offered.filter((value) => typeof value === "string" && !kept.includes(value));
    if (missing.length > 0) {
      errors.push({
        path: `/data${component.value.path}`,
        message: `every file starts kept: ${missing.map((value) => JSON.stringify(value)).join(", ")} ${missing.length === 1 ? "is" : "are"} not in the kept list`,
        hint: `seed ${component.value.path} with every offered path: ${offered.map((value) => JSON.stringify(value)).join(", ")}`,
      });
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/**
 * A question's reveal against its options where either sits in the data (DECISIONS 88): a bound reveal is held to the
 * reveal's shape at its pointer, and its answers to the options' values and to one for one pick; a written reveal over
 * bound options is refused at the options when they lack its answer. Both written is the validator's. A bound reveal
 * not in the data yet is nothing to check, and options already refused for their count are not read again.
 */
function revealInData(component, scope, model, refused) {
  const revealBound = isBinding(component.reveal);
  const optionsBound = isBinding(component.options);
  if (!revealBound && !optionsBound) {
    return undefined;
  }
  const revealPointer = revealBound ? dataPointer(component.reveal.path, scope) : "";
  const optionsPointer = optionsBound ? dataPointer(component.options.path, scope) : "";
  let reveal = revealBound ? resolvePath(component.reveal.path, model, scope) : component.reveal;
  if (reveal === undefined || (optionsBound && refused.has(optionsPointer))) {
    return undefined;
  }
  if (revealBound) {
    const shape = { errors: [], fail: (path, message, hint) => shape.errors.push({ path, message, hint }) };
    reveal = checkRevealShape(reveal, `/data${revealPointer}`, shape);
    if (reveal === undefined) {
      refused.add(revealPointer);
      return { ...shape.errors[0], hint: shape.errors[0].hint ?? PROP_HINTS["ChoiceCards.reveal"] };
    }
  }
  if (!isPlainObject(reveal)) {
    return undefined;
  }
  const several = Array.isArray(reveal.answer);
  const answers = several ? reveal.answer : [reveal.answer];
  const options = optionsBound ? resolvePath(component.options.path, model, scope) : component.options;
  if (Array.isArray(options)) {
    const values = options
      .filter(isPlainObject)
      .map((option) => option.value)
      .filter((value) => typeof value === "string");
    const missing = answers.findIndex((answer) => !values.includes(answer));
    if (missing >= 0) {
      const hint = `one of: ${values.join(", ")}`;
      return revealBound
        ? {
            path: `/data${revealPointer}/answer${several ? `/${missing}` : ""}`,
            message: `"${answers[missing]}" is not one of the options`,
            hint,
          }
        : {
            path: `/data${optionsPointer}`,
            message: `no option has the value "${answers[missing]}", the reveal's answer`,
            hint,
          };
    }
  }
  if (revealBound && component.variant !== "multipleSelection" && answers.length > 1) {
    return {
      path: `/data${revealPointer}/answer`,
      message: REVEAL_ONE_PICK,
      hint: '"variant": "multipleSelection", with no autoSubmit',
    };
  }
  return undefined;
}

/**
 * The key a card's mark is written under on a deck that is marked (DECISIONS 88): its `value`, else its `id`, as the
 * deck reports a card (`deckPicks` in the UI's binding); undefined when that is not a short string the marks can carry.
 */
function deckCardKey(card) {
  if (!isPlainObject(card)) {
    return undefined;
  }
  const key = typeof card.value === "string" && card.value !== "" ? card.value : card.id;
  return typeof key === "string" &&
    key.trim() &&
    key.length <= LIMITS.maxLabelChars &&
    !hasControlChars(key) &&
    !PROTOTYPE_KEYS.has(key)
    ? key
    : undefined;
}

/** Each card of a marked deck's list with a key of its own, refused at the first that has none or another's. */
function deckKeysInData(faces, scope, model, refused) {
  if (typeof faces.path !== "string") {
    return undefined;
  }
  const listPointer = dataPointer(faces.path, scope);
  const cards = resolvePath(faces.path, model, scope);
  if (!Array.isArray(cards) || refused.has(listPointer)) {
    return undefined;
  }
  const hint = 'a short word unique to the card, such as "manzana"; the answer gives each card\'s mark under it';
  const seen = new Map();
  for (const [i, card] of cards.entries()) {
    const key = deckCardKey(card);
    const path = `/data${listPointer}/${i}/value`;
    if (key === undefined) {
      return { path, message: "each card needs a value, the key its mark is written under", hint };
    }
    if (seen.has(key)) {
      return {
        path,
        message: `"${key}" is card ${seen.get(key)}'s value too: each card needs its own, the key its mark is written under`,
        hint,
      };
    }
    seen.set(key, i);
  }
  return undefined;
}

/**
 * A question starts unpicked (DECISIONS 88): a ChoiceCards with a reveal whose `value` binds an absolute path finds
 * nothing there in the data it is shown with (or an empty pick), since the reveal is drawn once there is a pick and a
 * seeded one would show the answer before the person chose. `validateCardStructure` runs it on the data it is given and
 * the door on the data `ui_show` is given; `ui_update` may set the pick (a typed answer closing the question), so
 * `checkBoundLists` does not run it. At most eight errors; never throws.
 *
 * @param {unknown} card
 * @param {unknown} data
 * @returns {{ ok: true } | { ok: false, errors: Array<{ path: string, message: string, hint: string }> }}
 */
export function checkUnpickedQuestions(card, data) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const model = isPlainObject(data) ? data : {};
  const errors = [];
  for (const component of components) {
    if (errors.length >= MAX_ERRORS) {
      break;
    }
    if (
      !isPlainObject(component) ||
      component.component !== "ChoiceCards" ||
      component.reveal === undefined ||
      !isBinding(component.value) ||
      !component.value.path.startsWith("/")
    ) {
      continue;
    }
    const path = component.value.path;
    const seeded = resolvePath(path, model, "");
    if (seeded === undefined || seeded === null || seeded === "" || (Array.isArray(seeded) && seeded.length === 0)) {
      continue;
    }
    errors.push({
      path: `/data${path}`,
      message: `a question starts unpicked: leave ${path} out of the data`,
      hint: "the person's tap writes it, and the answer is shown once it does",
    });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/**
 * A question's pick is one of its options (DECISIONS 88): a ChoiceCards with a reveal whose `value` binds an absolute
 * path holds there nothing, or an option's value: a string, or a list of them, one only on a question that takes one
 * pick. The card and the channel judge the pick by its value against the reveal's answer, so a pick that is no option
 * (the person's typed "Valletta" for the option "valletta") would be drawn as wrong. The press door holds a tap to the
 * options; `ui_update`, which may set the pick for a typed answer, is held here. At most eight errors; never throws.
 *
 * @param {unknown} card
 * @param {unknown} data
 * @returns {{ ok: true } | { ok: false, errors: Array<{ path: string, message: string, hint: string }> }}
 */
export function checkQuestionPicks(card, data) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const model = isPlainObject(data) ? data : {};
  const errors = [];
  for (const component of components) {
    if (errors.length >= MAX_ERRORS) {
      break;
    }
    if (
      !isPlainObject(component) ||
      component.component !== "ChoiceCards" ||
      component.reveal === undefined ||
      !isBinding(component.value) ||
      !component.value.path.startsWith("/")
    ) {
      continue;
    }
    const path = component.value.path;
    const pick = resolvePath(path, model, "");
    if (pick === undefined || pick === null || pick === "" || (Array.isArray(pick) && pick.length === 0)) {
      continue;
    }
    const options = isBinding(component.options) ? resolvePath(component.options.path, model, "") : component.options;
    const values = (Array.isArray(options) ? options : [])
      .filter(isPlainObject)
      .map((option) => option.value)
      .filter((value) => typeof value === "string");
    const hint = `one of: ${values.join(", ")}; when the answer matches no option, close the question with no pick`;
    if (Array.isArray(pick) && pick.length > 1 && component.variant !== "multipleSelection") {
      errors.push({ path: `/data${path}`, message: "this question takes one pick: one option's value", hint });
      continue;
    }
    const picks = Array.isArray(pick) ? pick : [pick];
    const wrong = picks.findIndex((item) => typeof item !== "string" || !values.includes(item));
    if (wrong >= 0) {
      const item = picks[wrong];
      errors.push({
        path: Array.isArray(pick) ? `/data${path}/${wrong}` : `/data${path}`,
        message:
          typeof item === "string"
            ? `"${item}" is not one of the options: a pick is an option's value`
            : "a pick is an option's value",
        hint,
      });
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/**
 * Once shown, a list of files' kept list is the person's (`checkFileChips`): `ui_update` may offer more files, but
 * never keeps or drops one for them. A file once offered on a card stays offered: taken back, it could be offered again
 * kept, over the person's removal of it (the person's removals live in the chat until they answer, and the chat lays
 * them over each revision), so a different set of files is a new card. A path offered before and after is kept after
 * exactly when it was kept before; a newly offered path is kept, so the person sees it and takes it off themselves,
 * since one left out would read as taken off by someone who never saw it. On an answered card the list is the
 * person's answer and does not change at all (`answered`). Refused at the list in the data, one error per list, at
 * most eight; never throws.
 *
 * @param {unknown} card
 * @param {unknown} before the data the card holds
 * @param {unknown} after the data the update would leave
 * @param {{ answered?: boolean }} [state] whether the card holds the person's answer
 * @returns {{ ok: true } | { ok: false, errors: Array<{ path: string, message: string, hint: string }> }}
 */
export function checkFileListUpdate(card, before, after, state = {}) {
  const components = isPlainObject(card) && Array.isArray(card.components) ? card.components : [];
  const errors = [];
  const offeredIn = (component, model) => {
    const list = isBinding(component.options) ? resolvePath(component.options.path, model, "") : component.options;
    return (Array.isArray(list) ? list : [])
      .filter(isPlainObject)
      .map((option) => option.value)
      .filter((value) => typeof value === "string");
  };
  const keptIn = (component, model) => {
    const list = resolvePath(component.value.path, model, "");
    return Array.isArray(list) ? list : [];
  };
  for (const component of components) {
    if (errors.length >= MAX_ERRORS) {
      break;
    }
    if (
      !isPlainObject(component) ||
      !isFileChips(component.component, component) ||
      !isBinding(component.value) ||
      !component.value.path.startsWith("/")
    ) {
      continue;
    }
    const was = { offered: offeredIn(component, before), kept: keptIn(component, before) };
    const now = { offered: offeredIn(component, after), kept: keptIn(component, after) };
    if (state.answered === true) {
      if (JSON.stringify(was) !== JSON.stringify(now)) {
        errors.push({
          path: `/data${component.value.path}`,
          message: "the card is answered: its list of files is the person's answer and does not change",
          hint: "show a new card to offer other files",
        });
      }
      continue;
    }
    const gone = was.offered.find((path) => !now.offered.includes(path));
    if (gone !== undefined) {
      errors.push({
        path: `/data${component.value.path}`,
        message: `${JSON.stringify(gone)} was offered on this card, so it stays offered: the person keeps or takes it off`,
        hint: "show a new card to offer another set of files",
      });
      continue;
    }
    for (const path of now.offered) {
      const offeredBefore = was.offered.includes(path);
      const keep = offeredBefore ? was.kept.includes(path) : true;
      if (now.kept.includes(path) === keep) {
        continue;
      }
      errors.push({
        path: `/data${component.value.path}`,
        message: !offeredBefore
          ? `${JSON.stringify(path)} is newly offered, so it starts kept: add it to the kept list in the same update`
          : keep
            ? `${JSON.stringify(path)} is kept by the person; only they take it off`
            : `${JSON.stringify(path)} was taken off by the person; only they keep it`,
        hint: "offer a file by adding it to both lists in one update, and take one back by removing it from both",
      });
      break;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

/** The data with the list at `pointer` cut to its first `count` items; the rest of the data as it was. */
function withListCut(model, pointer, count) {
  const copy = JSON.parse(JSON.stringify(model));
  const segments = pointer
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  const last = segments.pop();
  let parent = copy;
  for (const segment of segments) {
    parent = parent === null || typeof parent !== "object" ? undefined : parent[segment];
  }
  if (parent !== null && typeof parent === "object" && last !== undefined && Array.isArray(parent[last])) {
    parent[last] = parent[last].slice(0, count);
  }
  return copy;
}

/**
 * A card within the drawn-node cap (`LIMITS.maxRenderedNodes`) once its lists are expanded against `data`, as
 * `countRenderedNodes` counts it. The cap was counted but held by no door, so a card past it was stored, and every
 * check that walks the drawn card stopped at the cap and passed the rest unread: a 100-card flip deck's back pictures
 * reached the browser unchecked (DECISIONS 88). Refused at the longest list the card repeats a component over, with
 * how many of its items fit (57 cards of the flip-cards shape), else at the card. Run after `checkBoundLists`, whose
 * caps the count assumes. Never throws.
 *
 * @param {unknown} card
 * @param {unknown} data
 * @returns {{ ok: true } | { ok: false, errors: Array<{ path: string, message: string, hint: string }> }}
 */
export function checkRenderedNodes(card, data) {
  const cap = LIMITS.maxRenderedNodes;
  const model = isPlainObject(data) ? data : {};
  const lists = new Map();
  if (
    renderedNodes(card, model, (pointer, items) => lists.set(pointer, Math.max(items, lists.get(pointer) ?? 0))) <= cap
  ) {
    return { ok: true };
  }
  // The list whose cut alone brings the card within the cap: the outermost first (a list of groups before one group's
  // rows), the longest among those; a few tries, each a count bounded by the cap.
  const candidates = [...lists]
    .map(([pointer, items]) => ({ pointer, items }))
    .toSorted((a, b) => a.pointer.split("/").length - b.pointer.split("/").length || b.items - a.items)
    .slice(0, 16);
  const fitsWith = (list, count) => countRenderedNodes(card, withListCut(model, list.pointer, count)) <= cap;
  const longest = candidates.find((list) => fitsWith(list, 0));
  if (longest) {
    // The most items of that list the card draws within the cap: fits(low) holds, fits(high + 1) does not.
    let low = 0;
    let high = longest.items - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fitsWith(longest, middle)) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return {
      ok: false,
      errors: [
        {
          path: `/data${longest.pointer}`,
          message: `the card would draw more than ${cap} parts: at most ${low} of these ${longest.items} fit`,
          hint: `show at most ${low} here, the ones that matter, and say how many more there are; or split them across cards`,
        },
      ],
    };
  }
  return {
    ok: false,
    errors: [
      {
        path: "/components",
        message: `the card would draw more than ${cap} parts`,
        hint: "draw fewer: fewer items in its lists, or split it across cards",
      },
    ],
  };
}
