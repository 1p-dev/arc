/**
 * The vocabulary of the thread layout (`build-thread-layout.ts`): the rows it reads, the context it reads them in,
 * and the blocks it hands back. No React and no clock lives anywhere under this folder.
 */
import type { AssistantUsageAccounting, AssistantUsageBuckets } from "@/lib/message-converter";
import type { TeamChatDisplayMode, TeamChatRowInput } from "@/lib/team-chat-display";

/**
 * A thread row as the layout reads it: the converted row (`TeamChatRowInput`) plus what the caller knows about how it
 * draws. The caller decides nothing else; every rule on what is drawn lives in the layout.
 */
export type LayoutRow = TeamChatRowInput & {
  createdAt?: Date | string | number | null;
  /** An assistant row puts something other than its steps on screen. Left out, the row's own words and media decide. */
  hasBody?: boolean;
  /** The steps behind the row, as its progress log lists them once it has settled. */
  stepCount?: number;
  /** The row is the reply being produced now. */
  isRunning?: boolean;
  /**
   * A user row draws a footer row of its own (the operator's own bubble), where a chip can stand. Left out, a user row
   * with no provenance of anyone else's does. The converted thread says (`thread-layout-rows.ts`): a task card, a
   * restart notice and the like are user rows too, and have no footer.
   */
  hasFooter?: boolean;
};

export type LayoutContext = {
  /** The mode the chat is set to (its own, else the operator's for every chat). */
  mode: TeamChatDisplayMode;
  /** The setting does not apply here (a helper's, a harness's or another installation's chat): every row draws. */
  exempt: boolean;
  /** The chat's own agent: the author of its replies and the first name on a line. */
  ownAgentId?: string | null;
  /** The runs of messages between agents the operator has opened, by `TeamTally.runId`. */
  open?: ReadonlySet<string>;
  /**
   * Names have shown in this chat before (the caller remembers): they stay. The rows are only what the chat has loaded,
   * and the runtime does not say who else takes part, so a name that came with an older page must not go again.
   */
  namesSticky?: boolean;
};

/** One row of a turn, by what it is to the turn. */
export type TurnPiece =
  /** A reply with something to read. */
  | { kind: "body"; rowId: string }
  /** A reply with nothing to read (a `tools_load`, a message to a teammate): never drawn as a row of its own. */
  | { kind: "steps"; rowId: string }
  /** A message between agents. */
  | { kind: "team"; rowId: string }
  /** A row the thread draws as nothing. */
  | { kind: "quiet"; rowId: string };

/** An agent-set timer callback folded into a turn or silent-turn group (`timer-callback` with `setBy !== "person"`). */
export type TurnReminder = {
  id: string;
  /** Short operator-facing label from `data.uiMessage`, else `"Scheduled callback"`. */
  label: string;
  at?: LayoutRow["createdAt"];
  /** The reply id this reminder woke, so the expanded log places it above that turn's steps. */
  beforeRowId?: string;
};

/**
 * A footer a turn draws: the time, steps, models and usage of the reply that draws it, with those of the replies with
 * nothing to read that were folded into it (`turn-footer-owners.ts`), summed.
 */
export type TurnFooter = {
  /** The row that draws it: a reply with something to read, else the first of a group of replies with nothing to read. */
  rowId: string;
  /** Every reply the sums cover, in order, the drawing one included. */
  pieceIds: string[];
  /** The time the footer names: the drawing reply's own. */
  at: LayoutRow["createdAt"];
  /** Earliest reply timestamp in the footer group (for collapsed silent-turn time ranges). */
  firstAt?: LayoutRow["createdAt"];
  /** Latest reply timestamp in the footer group (for collapsed silent-turn time ranges). */
  lastAt?: LayoutRow["createdAt"];
  steps: number;
  /** The models that answered, the drawing reply's last (or the newest reply's for a bare group). */
  models: string[];
  usage?: AssistantUsageBuckets;
  usageAccounting?: AssistantUsageAccounting;
  /** Agent-set timer callbacks folded into this footer group, in chronological order. */
  reminders?: TurnReminder[];
};

/** The messages between agents that arrived together, for the chip (or the line) that stands for them. */
export type TeamTally = {
  /** The run's id: its first message's row id, which holds as more messages join. */
  runId: string;
  /** How many messages between agents the run holds. */
  count: number;
  /** The agents taking part, the chat's own first. */
  agentIds: string[];
  /** The names of the agents taking part that are not this installation's own. */
  names: string[];
  open: boolean;
  /** The row the line stands on, where no footer can hold the chip: the run's first message. */
  lineRowId: string;
};

export type ThreadBlock =
  /** The operator's own row, or any other user row that is not between agents. */
  | { kind: "user"; rowId: string; showName: boolean }
  /** A run of rows by one author, between two rows that end it. */
  | {
      kind: "turn";
      /** The head piece's row id: it holds as pieces join, so a new piece extends the same turn. */
      id: string;
      authorId: string;
      /** The agent's name over its replies: left out where it is plain who speaks (`names.ts`). */
      showName: boolean;
      pieces: TurnPiece[];
      /** The footers the turn draws, in order: one for each reply with something to read, and one for each group of replies with nothing to read that had none to join. */
      footers: TurnFooter[];
    }
  /** A message between agents that `show` draws as its own card. */
  | { kind: "card"; rowId: string }
  /** Anything else the thread draws as it always did. */
  | { kind: "other"; rowId: string };

/** What one row draws, for the component that renders it. */
export type RowPlan = {
  /** `none`: the row draws nothing here; its steps and words are in the turn's footer or behind the line. */
  draw: "row" | "none";
  /** `own`: the row's own footer; `turn`: its footer with the steps of replies folded into it; `none`: no footer. */
  footer: "own" | "turn" | "none";
  turn?: TurnFooter;
  /** Agent-set timer reminders folded onto a single reply (`footer: "own"`), shown inside its expanded log. */
  reminders?: TurnReminder[];
  /**
   * The messages between agents that arrived after this row, as a chip beside its footer: the row that stands just above
   * them. A reply, or the operator's own bubble. Never a reply that is still running: its footer slot holds its
   * progress line.
   */
  chip?: TeamTally;
  /** The messages between agents, as a line (or marker) before this row: where no footer stands above them to hold a chip. */
  line?: TeamTally;
  /** The row continues the same sender's row above it: no name, no avatar, a tighter gap (`MODE_RULES.mergeSender`). */
  continues?: true;
  /** The name over this row: left out (`false`) where it is plain who speaks. Absent: shown. */
  showName?: false;
  /** A message between agents drawn because its turn is open: it fades in as it is added, so the change can be followed. */
  reveal?: true;
};

export type ThreadLayout = {
  /** The mode the rows were laid out in: `show` for an exempt chat. */
  mode: TeamChatDisplayMode;
  /** Whether names show over the operator's words and the chat's own agent's: someone else takes part, or they showed before. */
  namesNeeded: boolean;
  blocks: ThreadBlock[];
  /** The runs of messages between agents, in thread order; none in `show`. */
  runs: TeamTally[];
  /** Every row that does not draw as it always did, by row id; empty in `show`. */
  plans: ReadonlyMap<string, RowPlan>;
};
