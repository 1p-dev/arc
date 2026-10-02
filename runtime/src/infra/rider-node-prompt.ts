import { DEVICE_HARDWARE_MAX_CHARS } from "../gateway/device-metadata-normalization.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import { isRiderBrowserSurfaceNode, RIDER_SHELL_CAP_PREFIX } from "./rider-contract.js";
import {
  readRiderAllFilesAccessFromCaps,
  readRiderFileGrantsFromCaps,
  readRiderModeFromCaps,
  readRiderToolsFromCaps,
  RIDER_FULL_ACCESS,
  riderAllFilesList,
  riderFileGrantList,
  riderModeLabel,
  type RiderFileAccess,
  type RiderFileGrant,
  type RiderMode,
  type RiderSurfaceTool,
} from "./rider-mode.js";

/**
 * The standing per-computer line the model reads before it plans anything.
 *
 * The agent should know which computers this chat may act on, and in what mode,
 * without probing for it: planning an action the computer will refuse, and
 * learning that only from the refusal, is the cost of leaving it out
 * (`planning/easy-rider/PLAN.md` section 6, operator ruling 2026-09-06).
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
 * The mode arrives as a `rider.mode:<mode>` capability because the connect
 * frame is closed to extra fields (see `rider-mode.ts`). The shell name, when
 * a companion reports one, arrives the same way as `rider.shell:<name>` (the
 * prefix belongs to the contract, `rider-contract.ts`, since both sides read
 * it); a companion that reports none simply renders without it. So do the ticked tools
 * (`rider.tool:<tool>`) and the folders the connection has been granted
 * (`rider.files:<r|rw>:<name>`), which is what lets the line read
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
export type RiderPromptNode = {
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

export type RiderPromptNodeSource = {
  listConnected: () => RiderPromptNode[];
};

let nodeSource: RiderPromptNodeSource | null = null;

/**
 * Hand the prompt builder the live node registry (or `null` to detach).
 *
 * Same shape as `setSkillsRemoteRegistry`: the gateway owns the registry and
 * lends it to the modules that must read it synchronously, so a prompt build
 * costs a map walk rather than a `node.list` round trip per turn.
 */
export function setRiderPromptNodeSource(source: RiderPromptNodeSource | null): void {
  nodeSource = source;
}

/** One line of prompt text, so a companion cannot break the fragment apart. */
function oneLine(value: string | undefined, maxChars: number): string {
  const collapsed = (value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars).trimEnd() : collapsed;
}

export { RIDER_SHELL_CAP_PREFIX };

/** The shell a computer declares, or undefined when it declares none. */
export function readRiderShellFromCaps(caps: readonly string[] | undefined): string | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(RIDER_SHELL_CAP_PREFIX)) {
      continue;
    }
    const name = oneLine(cap.slice(RIDER_SHELL_CAP_PREFIX.length), 40);
    if (name) {
      return name;
    }
  }
  return undefined;
}

/**
 * `files (Documents rw, Projects r)`, `files (everything rw)`, or "" when no
 * folder is granted.
 *
 * A whole-machine reach supersedes the saved list rather than joining it: the
 * grants are the view the person gets back on leaving Full access, not a limit
 * on what the verbs reach while they are in it.
 */
export function describeRiderFileGrants(grants: readonly RiderFileGrant[], all?: RiderFileAccess): string {
  if (all) {
    return `files (${riderAllFilesList(all)})`;
  }
  if (grants.length === 0) {
    return "";
  }
  const shown = grants.slice(0, MAX_FILE_GRANTS_SHOWN);
  const hidden = grants.length - shown.length;
  return `files (${[riderFileGrantList(shown), ...(hidden > 0 ? [`and ${hidden} more`] : [])].join(", ")})`;
}

/**
 * Does this mode's picker entry show options underneath it?
 *
 * Off admits nothing and Full access admits everything, so neither has ticks to
 * read: the name is the whole answer. Observe only and Change things both show
 * their options, and what a connection may do is which of them are ticked
 * (`planning/easy-rider/PLAN.md` section 6, operator ruling 2026-09-07).
 */
function modeShowsTicks(mode: RiderMode): boolean {
  return mode !== "off" && mode !== RIDER_FULL_ACCESS;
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
 * `rider.files.all:rw`, and that is a deliberate departure from
 * `planning/easy-rider/FULL-ACCESS.md`, which asks for `files (everything rw)`
 * here. Everything after the colon on this line is a limit the agent has to
 * plan around, and Full access has none: writing `Full access: files
 * (everything rw)` would put the one tool that reported its reach on a line
 * whose grammar says "these and no others", and so read as a mode that admits
 * files and not the screen, the input or the shell. The reach itself is not
 * lost -- it is a fact about the mode rather than about this computer, so the
 * nodes tool's own description carries it once instead of every standing line
 * carrying it again. What must never understate is the `roots` clause an fs
 * refusal names, and that reads `everything rw` (`riderFileReachFromCaps`).
 */
export function describeRiderAccess(
  mode: RiderMode,
  tools: readonly RiderSurfaceTool[],
  grants: readonly RiderFileGrant[],
  all?: RiderFileAccess,
): string {
  const label = riderModeLabel(mode);
  if (!modeShowsTicks(mode) || tools.length === 0) {
    return label;
  }
  const rendered = tools.map((tool) => (tool === "files" ? describeRiderFileGrants(grants, all) || "files" : tool));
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
 * say "not an Easy Rider computer": the standing line renders nothing for it
 * and the listing calls it a node host.
 */
export function describeRiderAccessFromCaps(caps: readonly string[] | undefined): string | undefined {
  const mode = readRiderModeFromCaps(caps);
  if (!mode) {
    return undefined;
  }
  return describeRiderAccess(
    mode,
    readRiderToolsFromCaps(caps),
    readRiderFileGrantsFromCaps(caps),
    readRiderAllFilesAccessFromCaps(caps),
  );
}

/**
 * The computer's name as the standing line renders it.
 *
 * Anything that names a computer to the model reads it from here, so a mode
 * change notice and the standing line cannot disagree about what a computer is
 * called. The operator's label wins over the machine's own name
 * (`shared/device-name.ts`), which is what makes two `host.example.com`s tellable
 * apart in a prompt as well as in the Devices list.
 */
export function riderComputerName(node: RiderPromptNode): string {
  return oneLine(resolveShownDeviceName(node), 60) || node.nodeId;
}

/**
 * `Frank's MacBook Air (MacBook Air (Mac15,12), Apple M3, 16 GB)`: the computer
 * as the model should picture it, name first and machine after.
 *
 * The name alone says which computer, and the hardware says what it can take on
 * -- whether a build, a video encode or a local model is a sensible thing to
 * suggest there at all (operator ruling 2026-09-11). The shape deliberately
 * matches the one `formatSurfaceEnvLine` renders for an attached Rider window
 * (`sessions/surface-presence.ts`), so a model that meets the same computer on
 * both surfaces reads it the same way. Capped and flattened here as well as at
 * the connect frame, because this is prompt prefix and a second guard costs
 * nothing.
 */
function riderComputerWithHardware(node: RiderPromptNode): string {
  const computer = riderComputerName(node);
  const hardware = oneLine(node.hardware, DEVICE_HARDWARE_MAX_CHARS);
  return hardware ? `${computer} (${hardware})` : computer;
}

/** The name of one connected computer, falling back to its node id. */
export function riderComputerNameForNodeId(nodeId: string): string {
  const node = nodeSource?.listConnected().find((candidate) => candidate.nodeId === nodeId);
  return node ? riderComputerName(node) : nodeId;
}

/**
 * `[Easy Rider on <computer> (<hardware>): <access>, <shell>]`, or "" when the
 * node reports no mode. The hardware half is dropped when the companion did not
 * say what machine it is.
 *
 * The granted folders belong inside the access clause rather than after it,
 * since they are what the ticked Files tool covers. Off and Full access carry
 * none: Off reaches nothing, and in Full access every file the account can
 * reach is open, so naming the folders somebody once granted would read as a
 * limit that is not there.
 *
 * A browser reads `[Easy Rider in Brave on Windows: Change things: page, act]`.
 * `in` rather than `on` because it is a place the agent works inside rather
 * than a machine it works on, and it carries neither of the computer's two
 * extra clauses: an extension can read no hardware, and a browser has no shell
 * to land a command in.
 */
export function buildRiderNodeFragment(node: RiderPromptNode): string {
  const access = describeRiderAccessFromCaps(node.caps);
  if (!access) {
    return "";
  }
  if (isRiderBrowserSurfaceNode(node)) {
    return `[Easy Rider in ${riderComputerName(node)}: ${access}]`;
  }
  const computer = riderComputerWithHardware(node);
  const clauses = [access];
  const shell = readRiderShellFromCaps(node.caps);
  if (shell) {
    clauses.push(shell);
  }
  return `[Easy Rider on ${computer}: ${clauses.filter(Boolean).join(", ")}]`;
}

/**
 * The standing lines for every reachable Easy Rider computer, one per line.
 *
 * Reachable means connected and reporting a mode; a headless node host reports
 * none and gets no line. Ordered by computer name so the rendered prefix does
 * not move when two computers reconnect in a different order.
 */
export function buildRiderNodeContext(): string {
  return listRiderLineNodes()
    .map((node) => node.line)
    .join("\n");
}

/** One reachable computer as a chat's transcript records it. */
export type RiderLineNode = {
  nodeId: string;
  /** The name the line uses, kept so a later "disconnected" can say it. */
  computer: string;
  mode: RiderMode;
  /** A paired computer, or a browser the extension paired: different tools reach each. */
  surface: "computer" | "browser";
  /** The standing line, `[Easy Rider on <computer> ...]` or `[Easy Rider in <browser> ...]`. */
  line: string;
};

/**
 * Every reachable Easy Rider computer with its standing line, in the line's
 * stable order. `rider-session-lines.ts` compares these with what a chat's
 * transcript last said about each computer.
 */
export function listRiderLineNodes(): RiderLineNode[] {
  const nodes = nodeSource?.listConnected() ?? [];
  const lines: RiderLineNode[] = [];
  for (const node of nodes.toSorted((a, b) => {
    const left = `${riderComputerName(a)} ${a.nodeId}`;
    const right = `${riderComputerName(b)} ${b.nodeId}`;
    return left.localeCompare(right);
  })) {
    const mode = readRiderModeFromCaps(node.caps);
    const line = mode === undefined ? "" : buildRiderNodeFragment(node);
    if (mode !== undefined && line) {
      lines.push({
        nodeId: node.nodeId,
        computer: riderComputerName(node),
        mode,
        surface: isRiderBrowserSurfaceNode(node) ? "browser" : "computer",
        line,
      });
    }
  }
  return lines;
}

/** One connected computer's standing line, with the access clause it carries. */
export type RiderAnnouncedLine = RiderLineNode & {
  /** `Change things: page, act, tabs`: the line's access clause, from `describeRiderAccessFromCaps`. */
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
export function riderAnnouncedLineForNodeId(nodeId: string): RiderAnnouncedLine | undefined {
  const node = nodeSource?.listConnected().find((candidate) => candidate.nodeId === nodeId);
  const mode = readRiderModeFromCaps(node?.caps);
  const access = describeRiderAccessFromCaps(node?.caps);
  if (!node || !mode || !access) {
    return undefined;
  }
  const line = buildRiderNodeFragment(node);
  if (!line) {
    return undefined;
  }
  return {
    nodeId: node.nodeId,
    computer: riderComputerName(node),
    mode,
    surface: isRiderBrowserSurfaceNode(node) ? "browser" : "computer",
    line,
    access,
  };
}
