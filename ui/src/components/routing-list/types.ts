import type { ReactNode } from "react";
import type { AccountKind } from "@/lib/accountKind";
import type { BillingPhrase } from "@/lib/billingPhrase";
import type { CoveredAccount } from "@/lib/coveredAccounts";
import type { ModelEffortSpec } from "@/monitors/hooks";
import type { RoutableListId } from "@/lib/routableListMove";

/**
 * The contract of the routing list: the one list every routing page draws
 * (Providers' accounts, a kind's models, Agent Models' chains). A page gives
 * it ONE array of rows, each with its place, and writes what comes back; a row
 * is in exactly one place by construction, so it can never be drawn twice.
 *
 * Places keep the code's names: "routable" is the upper list, "Used
 * automatically", and "notRoutable" the lower one, "Only when you pick it".
 */

export type RoutingPlace = RoutableListId;

/** A row's greyed state: it cannot serve right now, and says what fixes it. */
export interface RoutingRowFix {
  /** Why, in the operator's words ("Signed out", "Key rejected"). */
  reason: string;
  /** What to do about it: a link or a button the page owns. */
  action?: ReactNode;
}

export interface RoutingRow {
  /** Unique across the whole set, stable for the row's life. */
  id: string;
  place: RoutingPlace;
  /** The row's name ("gpt-image-2", "Claude"). */
  name: string;
  /** What draws the name, where a page makes it editable in place (Accounts). `name` still names the row for assistive technology. */
  title?: ReactNode;
  /**
   * The row's place in a run of rows that belong together (Accounts of one type): `start`, `middle` or `end`. From the
   * second row on, the divider above is a short dotted link with a chain glyph, not the solid line. Absent is a row on
   * its own, with a solid divider.
   */
  group?: "start" | "middle" | "end";
  /**
   * Optional visual card boundary key for standalone rows when `separateGroupCards` is set: contiguous ungrouped rows
   * sharing the same `cardKey` stay in one standalone card, and a change in `cardKey` (including to or from `undefined`)
   * starts a new standalone card without creating a linked group header, chain divider, or drag block.
   */
  cardKey?: string;
  /** A provider id for the logo (`ProviderLogo`); absent draws initials. */
  provider?: string;
  /** The account or provider the row is on ("ChatGPT", "OpenAI API key"). */
  account?: string;
  /** Wraps the account's line where the row is too narrow for it, so its end is never cut off (Accounts: the plan's name). */
  accountWraps?: boolean;
  /** The account's kind, drawn as the small tag beside the account. */
  accountKind?: AccountKind;
  /** How the account bills as a whole, drawn as the shared billing chip right after the kind tag (Accounts: "Pay per use"). */
  accountBilling?: BillingPhrase;
  /** How the row bills. The runtime's phrase; absent draws none. */
  billing?: BillingPhrase;
  /** One quiet line under the name ("Images are charged apart.", the reason a lower row is only picked). */
  note?: ReactNode;
  /**
   * Small status badges ("Cooling until 11:48", "Off", "Weak coding"): drawn in the row's right-hand cluster, on the
   * name's line and just before the page's controls (the effort button), never on a line of their own under the row.
   * On a narrow row the cluster wraps below the name, inside the row.
   */
  badges?: ReactNode;
  /** Greys the row and says what is wrong and how to mend it. The row stays movable. */
  fix?: RoutingRowFix;
  /** Pinned in its place: no grip, no menu, no button across the line. */
  locked?: boolean;
  /** Greys the row for a different reason than a fault (an ignored model). Free text. */
  muted?: boolean;
  /** Extra classes for the row's surface (Providers: the heavier grey of a whole provider switched off). */
  surfaceClassName?: string;
  /** A page's own items in the grip's menu, after the moves (Accounts: "Remove from <pool>", D-1207). */
  menuItems?: ReadonlyArray<{ label: string; onSelect: () => void }>;
}

export interface RoutingMove {
  /** `reorder` stays in its place; `across` crosses the line. */
  kind: "reorder" | "across";
  id: string;
  from: { place: RoutingPlace; index: number };
  to: { place: RoutingPlace; index: number };
  /** How the move was made, for a page that writes different things for each. */
  via: "drag" | "keyboard" | "button" | "menu";
}

export interface RoutingListProps {
  /** Every row, both places. Rows given twice are drawn once. */
  rows: readonly RoutingRow[];
  /**
   * A move happened. `next` is the whole set after it (canonical: the routable rows first). The component is
   * controlled: nothing moves until the page passes the new rows back, so a page can ask first (a row that can
   * bill) and drop the move on a No.
   */
  onChange: (next: RoutingRow[], move: RoutingMove) => void;
  /** Draw the line and the lower list. False is a list with no line (Agent Models' default order). Default true. */
  line?: boolean;
  /**
   * A list of one row and nothing else (no line, no other list) is drawn as a plain card: no heading, count, hint, grip
   * or rank, because there is nothing to order. Two rows, or any other list with a row in it, bring them all back.
   */
  plainWhenAlone?: boolean;
  /**
   * Split contiguous linked groups (`row.group`) into their own bounded surface cards separated by a gap, with runs of
   * standalone rows in their own surface cards between them. Keeps one unified draggable list and drop zone.
   */
  separateGroupCards?: boolean;
  /** The rows' headings, hints and empty states, by place. Defaults are the section 05 words. */
  automaticHeading?: ReactNode;
  automaticHint?: ReactNode;
  automaticEmpty?: ReactNode;
  pickedHeading?: ReactNode;
  pickedHint?: ReactNode;
  pickedEmpty?: ReactNode;
  /** A control beside the list's heading ("Reset the order", "Add a model"). */
  automaticAction?: ReactNode;
  /** What a page adds in the row, between its name and its billing chip (an effort button, a voice model). */
  renderControls?: (row: RoutingRow, context: RoutingRowContext) => ReactNode;
  /** What a page adds on the row's status line, under its name, after its note and fix (a test's result). */
  renderStatus?: (row: RoutingRow, context: RoutingRowContext) => ReactNode;
  /** What a page adds under a row, below its status line. */
  renderFooter?: (row: RoutingRow, context: RoutingRowContext) => ReactNode;
  /** A band across the top of a row, above its grip (Providers: a provider's own switch above its first account). */
  renderHeader?: (row: RoutingRow, context: RoutingRowContext) => ReactNode;
  /**
   * A row's options, drawn in place of its button across the line (the kind pages, Frank 2026-11-15: "put it ... in an
   * options dropdown like have on accounts"). `moves.across` moves the row over the line as that button did, through
   * `onChange`, so the page's asking and writing are unchanged.
   */
  renderOptions?: (row: RoutingRow, context: RoutingRowContext, moves: { across: () => void }) => ReactNode;
  /** A click on the row's body (opens the model's information). The grip and buttons never fire it. */
  onOpen?: (row: RoutingRow) => void;
  /** Draws a remove button on each row of the upper list when given. */
  onRemove?: (row: RoutingRow) => void;
  removeLabel?: string;
  /** Under the lower list ("More models come with providers you have not connected" and its button). */
  footer?: ReactNode;
  disabled?: boolean;
  /** True while fetching: space held, then skeleton rows after 300 ms, never a flash. */
  loading?: boolean;
  /** Tighter rows, for a list inside a dialog. */
  compact?: boolean;
  /** False where the order decides nothing: the rows have no grip and no rank, and still cross the line. Default true. */
  ordered?: boolean;
  /**
   * The list is part of a surface it sits on (a settings row that has opened): it draws none of its own, counts no rows
   * beside its headings, and on a phone keeps a row's controls on one line.
   */
  flush?: boolean;
  /** The surface under the list has a card's own colour, so the rows stand between lines. Unlike `flush`, it changes nothing else. */
  flat?: boolean;
  /** Classes on the element round the whole list, for a page that fits a `flush` list to the card it stands in. */
  className?: string;
  /** Names the lists for assistive technology when the headings are not text. */
  label?: string;
  /**
   * A row being dragged, wherever the pointer is, then null when the drag ends: for a page with a place of its own a
   * row can be dropped on (Agent Models' "Also used automatically").
   */
  onDragMove?: (row: RoutingRow, pointer: { x: number; y: number } | null) => void;
  /** A drag released: return true when the page took the row, and the list moves nothing. */
  onDragRelease?: (row: RoutingRow, pointer: { x: number; y: number }) => boolean;
}

export interface RoutingRowContext {
  place: RoutingPlace;
  /** Position within its place, from 0. */
  index: number;
  /** How many rows its place holds. */
  count: number;
}

// ---------------------------------------------------------------------------
// The pieces every routing page shares.
// ---------------------------------------------------------------------------

/** `BillingChip`: the phrase on a row. Renders nothing without one. */
export interface BillingChipProps {
  phrase: BillingPhrase | undefined;
  className?: string;
}

/**
 * `BillingConfirmDialog`: the one dialog for anything that can bill (section 05, "Anything that can bill asks once").
 * It names what Player One may then use the account or model for without asking, in counts, and who bills. The same
 * from every page; a page opens it before it writes, and writes on `onConfirm`.
 */
export interface BillingConfirmDialogProps {
  open: boolean;
  /** Called with false on Cancel, Escape or a click outside. */
  onOpenChange: (open: boolean) => void;
  /** Who bills ("OpenAI", "your OpenAI key"). */
  biller: string;
  /** The phrase of what is being switched on: "pay_per_use" or "plan_can_cost_extra". */
  phrase: Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra">;
  /** What it will be used for, in counts: `{ label: "Spoken replies", count: 1 }`, `{ label: "models", count: 31 }`. */
  uses: ReadonlyArray<{ label: string; count?: number }>;
  /** The accounts a yes to a model covers, for the question to name. */
  accounts?: readonly CoveredAccount[];
  /** The yes button's words. Defaults to "Use it automatically". */
  confirmLabel?: string;
  /**
   * The words of a use that is not "switch it on": an account put in a harness's list says what it does in its own
   * title, first and last paragraph and No button. Each left out keeps the default above.
   */
  copy?: { title?: string; lead?: string; intro?: string; outro?: string; cancelLabel?: string };
  /** True when the dialog opened automatically (next queued question or reopened after refusal): focuses Cancel and guards Allow for 500ms. */
  autoOpened?: boolean;
  onConfirm: () => void;
}

/** `EffortButton`: the effort level of a chain's row, opening the chat picker's own control. */
export interface EffortButtonProps {
  /** The model's name, for the control's heading and the button's accessible name. */
  modelName: string;
  /** The model's effort levels (`ModelChoice.effort`). Absent or levelless: the button says "Default" and is disabled. */
  spec: ModelEffortSpec | undefined;
  /** The level the entry sets, or null for "the default". */
  level: string | null;
  /** Called with the chosen level, or null for "Use the default". */
  onChange: (level: string | null) => void;
  disabled?: boolean;
}

/** The state of one Test (the same shape the model pages already keep). */
export type TestState =
  | { status: "testing" }
  | { status: "ok"; model: string; latencyMs: number; answer?: string }
  | { status: "fail"; title: string; message: string; kind?: string };

/**
 * `TestButton`: the quiet Test control in a row's right-hand controls, beside
 * its neighbours and their size (Frank, 2026-11-14: "move the test button
 * somewhere sensible"). A row that cannot be tested shows none: its status
 * line already says why. The page owns the call.
 */
export interface TestButtonProps {
  /** Names the button for assistive technology ("Test gpt-image-2, ChatGPT"). */
  label: string;
  state?: TestState;
  onTest: () => void;
}

/** `TestResult`: the last test's answer, on the row's status line under its name (`renderStatus`). */
export interface TestResultProps {
  /** Only an answered test draws anything (`testAnswered`). */
  state: Extract<TestState, { status: "ok" | "fail" }>;
}
