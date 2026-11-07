/**
 * The one importer of the chat card catalogue in `ui/`: the canon module
 * `runtime/src/canon/a2ui-chat-catalogue.mjs` (zero imports), reached through
 * the `@canon` alias (vite.config.ts, vitest.config.ts, tsconfig.app.json),
 * with its types from the `.d.mts` beside it. The renderer draws the
 * components, props, enums, icons and limits this file names, and nothing in
 * `ui/src` restates them (`a2ui-chat-catalogue.one-owner.test.ts` sweeps for
 * copies). Everything else under ui-cards imports from here.
 */
export {
  A2UI_VERSION,
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  COMPONENT_NAMES,
  DECK_MARKS,
  DISMISS_ACTION,
  ICONS,
  INPUT_COMPONENT_NAMES,
  LIMITS,
  MARK_MAX_CHARS,
  RATING_DEFAULT_SCALE,
  RECORD_FIELDS,
  REOPEN_ACTION,
  VAULT_PATH_PATTERN,
  vaultFieldTakesLongText,
  chartPointText,
  chartValueText,
  isAllowedLinkHref,
  isAllowedMediaUrl,
  choiceRevealed,
  readChoiceReveal,
  readChart,
  readCollapsedFields,
  readDoneLabels,
  readEditableFieldPaths,
  sameFieldValue,
  readDeckMarks,
  readMarkCode,
  readRouteStops,
  readStepProgress,
  readTable,
  resolveBindingPath,
} from "@canon/a2ui-chat-catalogue.mjs";
export type {
  ChartReading,
  ChoiceRevealReading,
  ComponentName,
  ComponentSpec,
  DeckMark,
  PropKind,
  PropSpec,
  RecordFieldSpec,
  RouteEnd,
  TableCell,
  TableColumn,
} from "@canon/a2ui-chat-catalogue.mjs";
