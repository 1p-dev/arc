import { DEVICE_HARDWARE_MAX_CHARS } from "../gateway/device-metadata-normalization.js";
import { DEVICE_LABEL_MAX_CHARS, resolveShownDeviceName } from "../shared/device-name.js";
import {
  isSidekickBrowserSurfaceNode,
  SIDEKICK_ACCOUNT_CAP_PREFIX,
  SIDEKICK_SHELL_CAP_PREFIX,
  SIDEKICK_SUDO_CAP_PREFIX,
  SIDEKICK_SUDO_STATES,
  type SidekickSudoState,
} from "./sidekick-contract.js";
import { oneLine } from "./sidekick-line-text.js";
import {
  readSidekickAllFilesAccessFromCaps,
  readSidekickFileGrantsFromCaps,
  readSidekickModeFromCaps,
  readSidekickToolsFromCaps,
  SIDEKICK_FULL_ACCESS,
  sidekickAllFilesList,
  sidekickFileGrantList,
  sidekickModeLabel,
  type SidekickFileAccess,
  type SidekickFileGrant,
  type SidekickMode,
  type SidekickSurfaceTool,
} from "./sidekick-mode.js";

/**
 * The standing per-computer line the model reads before it plans anything.
 *
 * The agent should know which computers this chat may act on, and in what mode,
 * without probing for it: planning an action the computer will refuse, and
 * learning that only from the refusal, is the cost of leaving it out
 * (`private-repo/1p/plans/sidekick/PLAN.md` section 6, operator ruling 2026-09-06).
 *
 * Every fact here is a node-registry fact and static for the life of the
 * connection, so the rendered text changes only when a computer attaches,
 * detaches or changes mode. That is still often enough to keep it out of the
 * cached system prompt: the prompt builder carries it on the model-bound
 * message tail with the surface block, where a change costs its own tokens
 * rather than the whole conversation behind it (agents/prompt/builder-hook.ts,
 * operator ruling 2026-09-11). The mode a computer reports is never a boundary
 * either -- the local gate on the computer is, and it refuses in its own words
 * whatever this line says.
 *
 * The mode arrives as a `sidekick.mode:<mode>` capability because the connect
 * frame is closed to extra fields (see `sidekick-mode.ts`). The shell name, when
 * a companion reports one, arrives the same way as `sidekick.shell:<name>` (the
 * prefix belongs to the contract, `sidekick-contract.ts`, since both sides read
 * it); a companion that reports none simply renders without it. So do the ticked tools
 * (`sidekick.tool:<tool>`) and the folders the connection has been granted
 * (`sidekick.files:<r|rw>:<name>`), which is what lets the line read
 * `Change things: screen, act, files (Documents rw, Projects r)` without a
 * round trip to the computer.
 */

/**
 * How many granted folders reach the line before the rest are counted.
 *
 * This is sent on every turn of every session that can see the computer, and
 * somebody may grant a dozen folders. The count is the honest short form: the
 * model learns there are more and asks the computer.
 */
const MAX_FILE_GRANTS_SHOWN = 8;

/** The only shape this module needs from a live node; the gateway registry satisfies it. */
export type SidekickPromptNode = {
  nodeId: string;
  /** The machine's own name, as the companion reported it at connect. */
  displayName?: string;
  /**
   * What the operator called this computer, off its pairing record. It wins
   * over `displayName`: the model should call a computer what its owner calls
   * it, and the Devices list and this line must not disagree.
   */
  label?: string;
  /**
   * The machine in one phrase, as the companion claimed it in its connect frame
   * and the handler normalized it (`gateway/device-metadata-normalization.ts`).
   * Static for the connection like everything else in this line.
   */
  hardware?: string;
  caps?: string[];
};

export type SidekickPromptNodeSource = {
  listConnected: () => SidekickPromptNode[];
};

let nodeSource: SidekickPromptNodeSource | null = null;

/**
 * Hand the prompt builder the live node registry (or `null` to detach).
 *
 * Same shape as `setSkillsRemoteRegistry`: the gateway owns the registry and
 * lends it to the modules that must read it synchronously, so a prompt build
 * costs a map walk rather than a `node.list` round trip per turn.
 */
export function setSidekickPromptNodeSource(source: SidekickPromptNodeSource | null): void {
  nodeSource = source;
}

/**
 * Read-only check of whether `nodeId` is currently connected in the bound node registry (no probe).
 * Returns `undefined` when no node registry is bound (e.g. unit tests or CLI calls without a live gateway).
 */
export function isSidekickNodeConnected(nodeId: string): boolean | undefined {
  if (!nodeSource) {
    return undefined;
  }
  const trimmed = nodeId.trim();
  if (!trimmed) {
    return false;
  }
  return nodeSource.listConnected().some((node) => node.nodeId === trimmed);
}

export { SIDEKICK_SHELL_CAP_PREFIX };

/**
 * What a computer may call its shell: a product name such as `PowerShell 7`,
 * `Windows PowerShell` or `bash`, at most 40 characters.
 *
 * The standing line is prompt text a computer writes about itself, inside a
 * bracket the model reads as the runtime's. So the value is admitted by what it
 * may contain, not cleaned of what it must not: flattening white space left `]`,
 * other control characters and the bidirectional marks that reorder what is
 * read (U+202E) in the line. A value outside this is dropped, and the line
 * renders without the clause.
 */
const SHELL_NAME_PATTERN = /^[A-Za-z0-9._+ -]{1,40}$/;

/** An account name: letters, digits and `. _ @ $ \ -`, at most 32 characters, the longest Linux allows. */
const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9._@$\\-]{1,32}$/;

/** The first non-empty value under a descriptive prefix, flattened and capped. */
function readCapValue(caps: readonly string[] | undefined, prefix: string, maxChars: number): string | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(prefix)) {
      continue;
    }
    const value = oneLine(cap.slice(prefix.length), maxChars);
    if (value) {
      return value;
    }
  }
  return undefined;
}

/**
 * The first non-empty value under a prefix, if it is wholly made of what
 * `allowed` admits, and nothing otherwise. The first one decides: a later cap
 * cannot stand in for one that was refused.
 */
function readAdmittedCapValue(
  caps: readonly string[] | undefined,
  prefix: string,
  allowed: RegExp,
): string | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(prefix)) {
      continue;
    }
    const value = cap.slice(prefix.length).trim();
    if (value) {
      return allowed.test(value) ? value : undefined;
    }
  }
  return undefined;
}

/** The shell a computer declares, or undefined when it declares none or names one this line will not repeat. */
export function readSidekickShellFromCaps(caps: readonly string[] | undefined): string | undefined {
  return readAdmittedCapValue(caps, SIDEKICK_SHELL_CAP_PREFIX, SHELL_NAME_PATTERN);
}

/** The account a computer's commands run as, or undefined when it names none or one that is not an account name. */
export function readSidekickAccountFromCaps(caps: readonly string[] | undefined): string | undefined {
  return readAdmittedCapValue(caps, SIDEKICK_ACCOUNT_CAP_PREFIX, ACCOUNT_NAME_PATTERN);
}

/** The sudo a computer reports, or undefined when it reports none or a state this build does not know. */
export function readSidekickSudoFromCaps(caps: readonly string[] | undefined): SidekickSudoState | undefined {
  const value = readCapValue(caps, SIDEKICK_SUDO_CAP_PREFIX, 8)?.toLowerCase();
  return SIDEKICK_SUDO_STATES.find((state) => state === value);
}

/** The standing line's words for each sudo state: what `sudo -n` will answer. */
const SUDO_CLAUSES: Record<SidekickSudoState, string> = {
  all: "sudo without a password",
  some: "sudo without a password for some commands",
  none: "no sudo",
};

/**
 * `files (Documents rw, Projects r)`, `files (everything rw)`, or "" when no
 * folder is granted.
 *
 * A whole-machine reach supersedes the saved list rather than joining it: the
 * grants are the view the person gets back on leaving Full access, not a limit
 * on what the verbs reach while they are in it.
 */
export function describeSidekickFileGrants(grants: readonly SidekickFileGrant[], all?: SidekickFileAccess): string {
  if (all) {
    return `files (${sidekickAllFilesList(all)})`;
  }
  if (grants.length === 0) {
    return "";
  }
  const shown = grants.slice(0, MAX_FILE_GRANTS_SHOWN);
  const hidden = grants.length - shown.length;
  return `files (${[sidekickFileGrantList(shown), ...(hidden > 0 ? [`and ${hidden} more`] : [])].join(", ")})`;
}

/**
 * Does this mode's picker entry show options underneath it?
 *
 * Off admits nothing and Full access admits everything, so neither has ticks to
 * read: the name is the whole answer. Observe only and Change things both show
 * their options, and what a connection may do is which of them are ticked
 * (`private-repo/1p/plans/sidekick/PLAN.md` section 6, operator ruling 2026-09-07).
 */
function modeShowsTicks(mode: SidekickMode): boolean {
  return mode !== "off" && mode !== SIDEKICK_FULL_ACCESS;
}

/**
 * `Change things: screen, act, files (Documents rw, Projects r)`.
 *
 * The grants ride on the `files` entry rather than as a clause of their own,
 * because the Files tick is what they are the detail of. They are shown only
 * when it is ticked: the person's grants are kept while Run commands is on and
 * the Files section is hidden, and listing folders a shell is not bound by
 * would read as a limit that is not there.
 *
 * A companion that reports no ticks at all renders the bare label. Nothing
 * ticked and nothing said are different answers, and only the computer's own
 * refusal can tell them apart.
 *
 * Full access stays the bare label whether or not the connection advertises
 * `sidekick.files.all:rw`, and that is a deliberate departure from
 * `private-repo/1p/plans/sidekick/sections/05-full-access.md`, which asks for `files (everything rw)`
 * here. Everything after the colon on this line is a limit the agent has to
 * plan around, and Full access has none: writing `Full access: files
 * (everything rw)` would put the one tool that reported its reach on a line
 * whose grammar says "these and no others", and so read as a mode that admits
 * files and not the screen, the input or the shell. The reach itself is not
 * lost -- it is a fact about the mode rather than about this computer, so the
 * nodes tool's own description carries it once instead of every standing line
 * carrying it again. What must never understate is the `roots` clause an fs
 * refusal names, and that reads `everything rw` (`sidekickFileReachFromCaps`).
 */
export function describeSidekickAccess(
  mode: SidekickMode,
  tools: readonly SidekickSurfaceTool[],
  grants: readonly SidekickFileGrant[],
  all?: SidekickFileAccess,
): string {
  const label = sidekickModeLabel(mode);
  if (!modeShowsTicks(mode) || tools.length === 0) {
    return label;
  }
  const rendered = tools.map((tool) => (tool === "files" ? describeSidekickFileGrants(grants, all) || "files" : tool));
  return `${label}: ${rendered.join(", ")}`;
}

/**
 * The same access text, read straight off a node's capabilities.
 *
 * This is the whole of what the standing line puts after the computer name
 * except the shell, and it is what the `devices` action of the nodes tool
 * reports for a connected computer (operator ruling 2026-09-07). One function
 * so the two surfaces cannot drift: a computer that tells the prompt it is in
 * `Change things: screen, act, files (Documents rw, Projects r)` must not tell
 * the listing it is merely in `Change things`, or an agent that reads the
 * listing plans a shell no tick ever granted and learns otherwise from a
 * refusal.
 *
 * Undefined when the node reports no mode, which is how both callers already
 * say "not an Sidekick computer": the standing line renders nothing for it
 * and the listing calls it a node host.
 */
export function describeSidekickAccessFromCaps(caps: readonly string[] | undefined): string | undefined {
  const mode = readSidekickModeFromCaps(caps);
  if (!mode) {
    return undefined;
  }
  return describeSidekickAccess(
    mode,
    readSidekickToolsFromCaps(caps),
    readSidekickFileGrantsFromCaps(caps),
    readSidekickAllFilesAccessFromCaps(caps),
  );
}

/**
 * The computer's name as the standing line renders it.
 *
 * Anything that names a computer to the model reads it from here, so a mode
 * change notice and the standing line cannot disagree about what a computer is
 * called. The label wins over the machine's own name (`shared/device-name.ts`),
 * which is what makes two `WORKSTATION1`s tellable apart in a prompt as well as
 * in the Devices list, and a label is never cut short here, so the name the line
 * shows is the name `node` resolves.
 */
export function sidekickComputerName(node: SidekickPromptNode): string {
  return oneLine(resolveShownDeviceName(node), DEVICE_LABEL_MAX_CHARS) || node.nodeId;
}

/**
 * `Frank's MacBook Air (MacBook Air (Mac15,12), Apple M3, 16 GB)`: the computer
 * as the model should picture it, name first and machine after.
 *
 * The name alone says which computer, and the hardware says what it can take on
 * -- whether a build, a video encode or a local model is a sensible thing to
 * suggest there at all (operator ruling 2026-09-11). The shape deliberately
 * matches the one `formatSurfaceEnvLine` renders for an attached Sidekick window
 * (`sessions/surface-presence.ts`), so a model that meets the same computer on
 * both surfaces reads it the same way. Capped and flattened here as well as at
 * the connect frame, because this is prompt prefix and a second guard costs
 * nothing.
 */
function sidekickComputerWithHardware(node: SidekickPromptNode): string {
  const computer = sidekickComputerName(node);
  const hardware = oneLine(node.hardware, DEVICE_HARDWARE_MAX_CHARS);
  return hardware ? `${computer} (${hardware})` : computer;
}

/** The name of one connected computer, falling back to its node id. */
export function sidekickComputerNameForNodeId(nodeId: string): string {
  const node = nodeSource?.listConnected().find((candidate) => candidate.nodeId === nodeId);
  return node ? sidekickComputerName(node) : nodeId;
}

/**
 * `[Sidekick on <computer> (<hardware>): <access>, <shell>, as <account>,
 * <sudo>]`, or "" when the node reports no mode. The hardware half is dropped
 * when the companion did not say what machine it is, and each clause after the
 * access when it did not say that either; the account and sudo come from a
 * Linux server (`SIDEKICK_ACCOUNT_CAP_PREFIX`).
 *
 * The granted folders belong inside the access clause rather than after it,
 * since they are what the ticked Files tool covers. Off and Full access carry
 * none: Off reaches nothing, and in Full access every file the account can
 * reach is open, so naming the folders somebody once granted would read as a
 * limit that is not there.
 *
 * A browser reads `[Sidekick in Brave on Windows: Change things: page, act]`.
 * `in` rather than `on` because it is a place the agent works inside rather
 * than a machine it works on, and it carries neither of the computer's two
 * extra clauses: an extension can read no hardware, and a browser has no shell
 * to land a command in.
 */
export function buildSidekickNodeFragment(node: SidekickPromptNode): string {
  const access = describeSidekickAccessFromCaps(node.caps);
  if (!access) {
    return "";
  }
  if (isSidekickBrowserSurfaceNode(node)) {
    return `[Sidekick in ${sidekickComputerName(node)}: ${access}]`;
  }
  const computer = sidekickComputerWithHardware(node);
  const clauses = [access];
  const shell = readSidekickShellFromCaps(node.caps);
  if (shell) {
    clauses.push(shell);
  }
  const account = readSidekickAccountFromCaps(node.caps);
  if (account) {
    clauses.push(`as ${account}`);
  }
  const sudo = readSidekickSudoFromCaps(node.caps);
  if (sudo) {
    clauses.push(SUDO_CLAUSES[sudo]);
  }
  return `[Sidekick on ${computer}: ${clauses.filter(Boolean).join(", ")}]`;
}

/**
 * The standing lines for every reachable Sidekick computer, one per line.
 *
 * Reachable means connected and reporting a mode; a headless node host reports
 * none and gets no line. Ordered by computer name so the rendered prefix does
 * not move when two computers reconnect in a different order.
 */
export function buildSidekickNodeContext(): string {
  return listSidekickLineNodes()
    .map((node) => node.line)
    .join("\n");
}

/** One reachable computer as a chat's transcript records it. */
export type SidekickLineNode = {
  nodeId: string;
  /** The name the line uses, kept so a later "disconnected" can say it. */
  computer: string;
  mode: SidekickMode;
  /** A paired computer, or a browser the extension paired: different tools reach each. */
  surface: "computer" | "browser";
  /** The standing line, `[Sidekick on <computer> ...]` or `[Sidekick in <browser> ...]`. */
  line: string;
};

/**
 * Every reachable Sidekick computer with its standing line, in the line's
 * stable order. `sidekick-session-lines.ts` compares these with what a chat's
 * transcript last said about each computer.
 */
export function listSidekickLineNodes(): SidekickLineNode[] {
  const nodes = nodeSource?.listConnected() ?? [];
  const lines: SidekickLineNode[] = [];
  for (const node of nodes.toSorted((a, b) => {
    const left = `${sidekickComputerName(a)} ${a.nodeId}`;
    const right = `${sidekickComputerName(b)} ${b.nodeId}`;
    return left.localeCompare(right);
  })) {
    const mode = readSidekickModeFromCaps(node.caps);
    const line = mode === undefined ? "" : buildSidekickNodeFragment(node);
    if (mode !== undefined && line) {
      lines.push({
        nodeId: node.nodeId,
        computer: sidekickComputerName(node),
        mode,
        surface: isSidekickBrowserSurfaceNode(node) ? "browser" : "computer",
        line,
      });
    }
  }
  return lines;
}

/** One connected computer's standing line, with the access clause it carries. */
export type SidekickAnnouncedLine = SidekickLineNode & {
  /** `Change things: page, act, tabs`: the line's access clause, from `describeSidekickAccessFromCaps`. */
  access: string;
};

/**
 * The standing line of one connected computer and its access clause, or
 * undefined when it is not connected or reports no mode.
 *
 * An announcement records the line, so the next turn's comparison sees the
 * change it already carries and writes nothing more. The model reads the
 * announcement's text and never its data, so the text has to say the access
 * the line says; the clause comes back with the line so the two are read from
 * one registry entry at one moment.
 */
export function sidekickAnnouncedLineForNodeId(nodeId: string): SidekickAnnouncedLine | undefined {
  const node = nodeSource?.listConnected().find((candidate) => candidate.nodeId === nodeId);
  const mode = readSidekickModeFromCaps(node?.caps);
  const access = describeSidekickAccessFromCaps(node?.caps);
  if (!node || !mode || !access) {
    return undefined;
  }
  const line = buildSidekickNodeFragment(node);
  if (!line) {
    return undefined;
  }
  return {
    nodeId: node.nodeId,
    computer: sidekickComputerName(node),
    mode,
    surface: isSidekickBrowserSurfaceNode(node) ? "browser" : "computer",
    line,
    access,
  };
}
