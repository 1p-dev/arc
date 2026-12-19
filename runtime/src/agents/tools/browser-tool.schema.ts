import { Type } from "@sinclair/typebox";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";

const BROWSER_ACT_KINDS = [
  "click",
  "type",
  "press",
  "hover",
  "drag",
  "select",
  "fill",
  "resize",
  "wait",
  "evaluate",
  "close",
] as const;

const BROWSER_TOOL_ACTIONS = [
  "status",
  "start",
  "stop",
  "profiles",
  "sessions",
  "create_profile",
  "delete_profile",
  "link_profile",
  "unlink_profile",
  "set_default_profile",
  "observe",
  "start_login",
  "login_status",
  "finish_login",
  "tabs",
  "open",
  "focus",
  "close",
  "claim",
  "snapshot",
  "screenshot",
  "navigate",
  "console",
  "pdf",
  "upload",
  "dialog",
  "act",
] as const;

const BROWSER_TARGETS = ["sandbox", "host", "node"] as const;

const BROWSER_SNAPSHOT_FORMATS = ["aria", "ai"] as const;
const BROWSER_SNAPSHOT_MODES = ["efficient"] as const;
const BROWSER_SNAPSHOT_REFS = ["role", "aria"] as const;

const BROWSER_IMAGE_TYPES = ["png", "jpeg"] as const;

// NOTE: Using a flattened object schema instead of Type.Union([Type.Object(...), ...])
// because Claude API on Vertex AI rejects nested anyOf schemas as invalid JSON Schema.
// The discriminator (kind) determines which properties are relevant; runtime validates.
const BROWSER_LOCATE_KINDS = ["click", "type", "select"] as const;

const FIND_DESCRIPTION =
  'Instead of ref: what to act on, in your own words ("the Continue button under the delivery address"). Another model picks the element from the page, so no snapshot is needed; the result says what was pressed. For click, type and select.';

const STEP_FIND_DESCRIPTION =
  "Same as top-level `find`: what to act on in your own words, instead of `ref` (for click, type and select).";

// One step of a sequence: what to act on in words, and the action's own fields.
const BrowserLocateStepSchema = Type.Object({
  kind: stringEnum(BROWSER_LOCATE_KINDS),
  find: Type.Optional(Type.String({ description: STEP_FIND_DESCRIPTION })),
  ref: Type.Optional(
    Type.String({
      description:
        "Instead of find: an actionable ref you already hold from a snapshot. When every step has a ref they run as one batch.",
    }),
  ),
  text: Type.Optional(Type.String({ description: "What a type step types." })),
  submit: Type.Optional(
    Type.Boolean({
      description: "Press Enter after typing: needed where Enter is what adds or sends (a to-do, a search box).",
    }),
  ),
  slowly: Type.Optional(Type.Boolean()),
  values: Type.Optional(Type.Array(Type.String({ description: "What a select step chooses." }))),
  doubleClick: Type.Optional(Type.Boolean()),
  button: Type.Optional(Type.String()),
  modifiers: Type.Optional(Type.Array(Type.String())),
});

const STEPS_DESCRIPTION =
  "Up to 8 steps run in order in one call, each naming its element with find (in words) or ref (one you hold): a login or a form. Every find step is located at once; after a click that is not the last step the rest are located again. Steps that all have a ref run as one batch. Stops at the first step it is not sure of, or that fails, and says which steps did not run.";

const EXPECT_DESCRIPTION =
  "What the page should show after the act (state what should be present, not absent; checked after the last step when using `steps`). Returns yes, no or not sure.";

const GOAL_DESCRIPTION =
  'A short task a decision model does on the page with no chat model in the loop ("log in", "reach the delivery step"); give doneWhen too. Per call: at most 16 actions, one site unless sites names more, and it never presses pay, order, send, delete or publish. It stops before such a press and hands back with the page\'s snapshot, as it also does when unsure, when it needs something it was not given, or when a password or card field holds a value it did not type. Every step is reported. Needs a decision model; otherwise use steps.';

const DONE_WHEN_DESCRIPTION =
  'With goal: what the page shows when the goal is done ("the address step of checkout is open"). Say what should be there, not what should be gone.';

const INPUTS_DESCRIPTION =
  'With goal: what it may type, by key: { "email": { "text": "ada@example.com", "describe": "the account email" } }. The decision model sees the keys, never the text.';

const SITES_DESCRIPTION =
  'With goal: further sites it may work on beside the one the page is on ("login.shop.example").';

const BrowserActSchema = Type.Object({
  goal: Type.Optional(Type.String({ description: GOAL_DESCRIPTION })),
  doneWhen: Type.Optional(Type.String({ description: DONE_WHEN_DESCRIPTION })),
  inputs: Type.Optional(Type.Object({}, { additionalProperties: true, description: INPUTS_DESCRIPTION })),
  sites: Type.Optional(Type.Array(Type.String(), { maxItems: 5, description: SITES_DESCRIPTION })),
  // Optional only for steps, which carry a kind per step; every other act names it.
  kind: Type.Optional(stringEnum(BROWSER_ACT_KINDS)),
  find: Type.Optional(Type.String({ description: FIND_DESCRIPTION })),
  steps: Type.Optional(Type.Array(BrowserLocateStepSchema, { maxItems: 8, description: STEPS_DESCRIPTION })),
  expect: Type.Optional(Type.String({ description: EXPECT_DESCRIPTION })),
  // Common fields
  targetId: Type.Optional(Type.String()),
  ref: Type.Optional(
    Type.String({
      description:
        'Actionable e... ref from snapshotFormat="ai". Raw ax... ids from snapshotFormat="aria" are inspection-only.',
    }),
  ),
  // click
  doubleClick: Type.Optional(Type.Boolean()),
  button: Type.Optional(Type.String()),
  modifiers: Type.Optional(Type.Array(Type.String())),
  // type
  text: Type.Optional(Type.String()),
  submit: Type.Optional(Type.Boolean()),
  slowly: Type.Optional(Type.Boolean()),
  // press
  key: Type.Optional(Type.String()),
  delayMs: Type.Optional(Type.Number()),
  // drag
  startRef: Type.Optional(Type.String()),
  endRef: Type.Optional(Type.String()),
  // select
  values: Type.Optional(Type.Array(Type.String())),
  // fill - use permissive array of objects
  fields: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
  // resize
  width: Type.Optional(Type.Number()),
  height: Type.Optional(Type.Number()),
  // wait
  timeMs: Type.Optional(Type.Number()),
  selector: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
  loadState: Type.Optional(Type.String()),
  textGone: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Number()),
  // evaluate
  fn: Type.Optional(Type.String()),
});

// IMPORTANT: OpenAI function tool schemas must have a top-level `type: "object"`.
// A root-level `Type.Union([...])` compiles to `{ anyOf: [...] }` (no `type`),
// which OpenAI rejects ("Invalid schema ... type: None"). Keep this schema an object.
export const BrowserToolSchema = Type.Object({
  action: stringEnum(BROWSER_TOOL_ACTIONS),
  target: optionalStringEnum(BROWSER_TARGETS, {
    description:
      '"sandbox" names a sandboxed agent\'s own browser. "host" and "node" name no browser on their own: profile and node do.',
  }),
  node: Type.Optional(
    Type.String({
      description:
        "Browser name: the person's browser from its standing line (`[Sidekick in <name>: ...]`) or a node-hosted browser.",
    }),
  ),
  relay: Type.Optional(
    Type.Boolean({
      description:
        "Debugging override for a person's own browser; omit it and each call takes the path it needs. true drives their tab over the whole DevTools protocol from the first call; false holds to their extension's own routes and lets its refusal through.",
    }),
  ),
  profile: Type.Optional(
    Type.String({
      description: "A managed browser on this instance, by its profile name. With node, that browser's own profile.",
    }),
  ),
  color: Type.Optional(Type.String()),
  cdpUrl: Type.Optional(Type.String()),
  userDataDir: Type.Optional(Type.String()),
  driver: optionalStringEnum(["player-one", "existing-session"] as const),
  makeDefault: Type.Optional(Type.Boolean()),
  startUrl: Type.Optional(Type.String()),
  resumeAutomation: Type.Optional(Type.Boolean()),
  targetUrl: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
  targetId: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Number()),
  maxChars: Type.Optional(Type.Number()),
  mode: optionalStringEnum(BROWSER_SNAPSHOT_MODES),
  read: Type.Optional(
    Type.String({
      description:
        'With snapshot: one question about the page (for example "the item total"); returns only the answering passage instead of the full page.',
    }),
  ),
  snapshotFormat: optionalStringEnum(BROWSER_SNAPSHOT_FORMATS, {
    description:
      'Use "ai" for UI actions and actionable e... refs. "aria" returns inspection-only raw accessibility nodes with non-actionable ax... ids.',
  }),
  refs: optionalStringEnum(BROWSER_SNAPSHOT_REFS, {
    description:
      'Reference strategy for actionable AI snapshots. Supplying refs automatically selects snapshotFormat="ai". Prefer "aria" for stable Playwright e... refs.',
  }),
  interactive: Type.Optional(Type.Boolean()),
  compact: Type.Optional(Type.Boolean()),
  depth: Type.Optional(Type.Number()),
  selector: Type.Optional(
    Type.String({
      description:
        "CSS selector. With snapshot: scopes the snapshot to it. With screenshot: the element to shoot (as element; not with ref).",
    }),
  ),
  frame: Type.Optional(
    Type.String({
      description:
        "CSS selector of an iframe. With snapshot (read included): scopes it to that frame. With screenshot or upload: the frame to find element or selector in; a ref already belongs to its snapshot's frame.",
    }),
  ),
  labels: Type.Optional(
    Type.Boolean({ description: "snapshot only: adds a screenshot with each ref labelled on the page." }),
  ),
  fullPage: Type.Optional(Type.Boolean()),
  ref: Type.Optional(
    Type.String({
      description:
        'Actionable e... ref from snapshotFormat="ai". Raw ax... ids from snapshotFormat="aria" are inspection-only.',
    }),
  ),
  element: Type.Optional(Type.String()),
  type: optionalStringEnum(BROWSER_IMAGE_TYPES, {
    description:
      "screenshot: png or jpeg. Your own browser through the Sidekick extension sends JPEG 80 when you leave it out; other browsers send PNG.",
  }),
  maxLongEdge: Type.Optional(
    Type.Number({
      description:
        "screenshot, your own browser through the Sidekick extension: the longest side in px. Defaults to this model's limit.",
    }),
  ),
  quality: Type.Optional(
    Type.Number({ description: "screenshot, your own browser through the Sidekick extension: JPEG quality 1 to 100." }),
  ),
  region: Type.Optional(
    Type.Object(
      { x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() },
      {
        description:
          "screenshot, your own browser through the Sidekick extension: only this rectangle of the viewport, in CSS px, at full resolution.",
      },
    ),
  ),
  level: Type.Optional(Type.String()),
  paths: Type.Optional(Type.Array(Type.String())),
  inputRef: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Number()),
  accept: Type.Optional(Type.Boolean()),
  promptText: Type.Optional(Type.String()),
  // Legacy flattened act params (preferred: request={...})
  kind: Type.Optional(stringEnum(BROWSER_ACT_KINDS)),
  find: Type.Optional(Type.String({ description: FIND_DESCRIPTION })),
  steps: Type.Optional(Type.Array(BrowserLocateStepSchema, { maxItems: 8, description: STEPS_DESCRIPTION })),
  expect: Type.Optional(Type.String({ description: EXPECT_DESCRIPTION })),
  goal: Type.Optional(Type.String({ description: GOAL_DESCRIPTION })),
  doneWhen: Type.Optional(Type.String({ description: DONE_WHEN_DESCRIPTION })),
  inputs: Type.Optional(Type.Object({}, { additionalProperties: true, description: INPUTS_DESCRIPTION })),
  sites: Type.Optional(Type.Array(Type.String(), { maxItems: 5, description: SITES_DESCRIPTION })),
  doubleClick: Type.Optional(Type.Boolean()),
  button: Type.Optional(Type.String()),
  modifiers: Type.Optional(Type.Array(Type.String())),
  text: Type.Optional(Type.String()),
  submit: Type.Optional(Type.Boolean()),
  slowly: Type.Optional(Type.Boolean()),
  key: Type.Optional(Type.String()),
  delayMs: Type.Optional(Type.Number()),
  startRef: Type.Optional(Type.String()),
  endRef: Type.Optional(Type.String()),
  values: Type.Optional(Type.Array(Type.String())),
  fields: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
  width: Type.Optional(Type.Number()),
  height: Type.Optional(Type.Number()),
  timeMs: Type.Optional(Type.Number()),
  textGone: Type.Optional(Type.String()),
  loadState: Type.Optional(Type.String()),
  fn: Type.Optional(Type.String()),
  request: Type.Optional(BrowserActSchema),
  confirm: Type.Optional(Type.String({ maxLength: 200, description: "Token from a confirm-required reply." })),
  reason: Type.Optional(Type.String({ maxLength: 500, description: "Why, in one line." })),
});
