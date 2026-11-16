/**
 * A read-only copy of a chat: the names, caps and snapshot shape the copy's
 * modules share (the Share dialog's "Share a read-only copy").
 *
 * A copy is a SNAPSHOT, taken when it is shared and again on "Update copy",
 * never a live view of the chat. It is stored apart from the transcript, and
 * the public route serves that snapshot and nothing else. A LEAF: it imports
 * nothing, so the builder, the renderer and the route load it alone.
 */

/** The public page, on the prefix every front door already sends to the gateway (`/__a2a__`). */
export const READONLY_ROUTE_PREFIX = "/__a2a__/read";

/** What a token is derived for, so a copy's token can never be a share link's (and back). */
export const READONLY_TOKEN_DOMAIN = "readonly:";

/** How the operator is named in a copy: their display name, or "Operator". */
export const READONLY_OPERATOR_LABELS = ["name", "operator"] as const;
export type ReadonlyOperatorLabel = (typeof READONLY_OPERATOR_LABELS)[number];

/** The chat's Show/Compact/Hide setting for messages between agents, as the copy was taken with it. */
export type ReadonlyAgentMessages = "show" | "compact" | "hide";

/** Who may open a copy: anyone with the link (no sign-in, no cookie read), or only people signed in to this instance. */
export const READONLY_ACCESS_MODES = ["anyone", "signed_in"] as const;
export type ReadonlyAccess = (typeof READONLY_ACCESS_MODES)[number];

/** A Live copy's snapshot is taken again at most this often, after a turn in the chat ends. */
export const READONLY_LIVE_REFRESH_MS = 15_000;
/** How often a Live page asks for a newer update, in place (`follow-script.ts`); an unchanged copy costs a 304. */
export const READONLY_LIVE_POLL_MS = 10_000;
/** How often a Live page reloads itself when its reader's browser runs no script (a `<noscript>` meta refresh). */
export const READONLY_LIVE_PAGE_REFRESH_SECONDS = 20;
/** The most files a copy offers: the chat's file tabs and the files its agent links, in that order. */
export const READONLY_SHARED_FILES_MAX = 50;

/**
 * The read page's files panel beside the chat, on a wide screen: its share of
 * the window, in percent. It opens at the share the app's own tabs open at
 * beside a chat, between the same bounds (`ui/src/components/panels/panels-split.ts`,
 * pinned by `viewer-split.ui-parity.test.ts`), and a reader's drag is kept in
 * their browser under a key of its own (Frank, 2026-11-16: "make the preview
 * window on share draggable ... the same as we have on the real site").
 */
export const READONLY_VIEWER_SPLIT = {
  key: "player-one:readonly-files-split",
  fallback: 73,
  min: 35,
  max: 85,
} as const;

/** A workspace file a copy may offer, by its workspace and path (never shown to a reader). */
export type ReadonlyFilePick = { workspaceId: string; path: string };

/**
 * The settings that change what a copy holds, beyond the chat itself
 * (`retake-rule.ts`): on a Copy, one that shows readers less applies to the
 * stored snapshot at once, and one that shows them more waits for Update copy.
 * Who may open it, how long its link works and which files are not shared are
 * read at each request instead.
 */
export type ReadonlyContentSettings = {
  operatorLabel: ReadonlyOperatorLabel;
};

/** A file a copy offers, as the dialog lists it: its address on the page and its name. */
export type ReadonlyOfferedFile = { id: string; name: string };

/** The most files a copy's operator may mark as not shared. */
export const READONLY_EXCLUDED_MAX = 500;

/** What a Copy's settings show that its snapshot does not yet: each waits for Update copy. UI copy pinned by the parity test. */
export const READONLY_WAITING_PARTS = ["operator_name"] as const;
export type ReadonlyWaitingPart = (typeof READONLY_WAITING_PARTS)[number];

export const READONLY_STATES = ["active", "ended", "expired"] as const;
export type ReadonlyState = (typeof READONLY_STATES)[number];

const KIB = 1024;
const MIB = 1024 * KIB;

/** One message's text in a copy, past which it is cut with a note. */
export const READONLY_TEXT_MAX_CHARS = 100_000;
/** The snapshot's JSON, past which a copy is refused as too long. */
export const READONLY_SNAPSHOT_MAX_BYTES = 24 * MIB;
/** One image or attachment carried into a copy; a larger one is named and left out. */
export const READONLY_FILE_MAX_BYTES = 25 * MIB;
/** All of a copy's files together; past it, later files are named and left out. */
export const READONLY_FILES_MAX_BYTES = 200 * MIB;
/** How many files one copy carries; past it, later files are named and left out. */
export const READONLY_FILES_MAX_COUNT = 500;
/** Reads of copies' pages and files from one address a minute (the public links' window); a page with many images fits. */
export const READONLY_READS_PER_MINUTE = 300;

/** Image types a copy shows inline; every other file is offered as a download. */
export const READONLY_INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

/** A file the snapshot carries, by its index; `bytes` 0 and `left` set when it was left out. */
export type ReadonlyFile = {
  /**
   * Its address on the page (`/f/<id>`, `/p/<id>`), the same at every snapshot
   * of the copy (`file-id.ts`). Absent on a snapshot an older build wrote,
   * whose files are addressed by their place.
   */
  id?: string;
  name: string;
  mimeType: string;
  bytes: number;
  /** Why it is not in the copy (too large, missing); the page names it without a link. */
  left?: "too_large" | "missing";
};

/** A part of an agent's reply. A copy holds no tool step (Frank, 2026-11-16); one an older build kept is never drawn. */
export type ReadonlyAgentPart = { type: "text"; text: string } | { type: "image"; file: number };

export type ReadonlyItem =
  | { kind: "operator"; at: number | null; text: string; files: number[] }
  | { kind: "agent"; at: number | null; parts: ReadonlyAgentPart[] }
  /** A message between agents, shown in full (Show). */
  | { kind: "other"; at: number | null; from: string; text: string }
  /** A run of messages between agents, folded to one line (Compact). */
  | { kind: "others"; at: number | null; from: string[]; count: number };

/** What the public page draws, and nothing else. Every text in it is already masked. */
export type ReadonlySnapshot = {
  v: 1;
  title: string;
  takenAt: number;
  operatorName: string;
  agentName: string;
  agentMessages: ReadonlyAgentMessages;
  items: ReadonlyItem[];
  files: ReadonlyFile[];
  /** Live: the page follows the chat, taken again after each turn. Absent on a snapshot an older build wrote. */
  live?: boolean;
  /** The files offered for preview, as indexes into `files`, in the order the operator picked them. */
  shared?: number[];
  /** The folder this snapshot's files are in; absent on a snapshot an older build wrote (`files`). */
  filesDir?: string;
};
