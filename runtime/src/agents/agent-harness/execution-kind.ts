/**
 * A harness agent's execution kind is `acp`, and its `agent_harness` row is
 * what says so (round brief: "the roster's executionKind comes from the row"),
 * not a `runtime` block in its `agent.json`. One fact in one place: the
 * registration and the row cannot disagree, since the registration of a
 * harness agent carries no block.
 *
 * The row decides only for a registration that declares the local kind (no
 * block, or `embedded`). One that declares `acp` or `a2a` keeps it, and one
 * naming a kind this build cannot read stays unread: neither is made more
 * local by a row.
 */

import {
  type AgentExecutionKind,
  DEFAULT_AGENT_EXECUTION_KIND,
  resolveAgentExecutionKind,
} from "../../canon/agent-execution-kind.js";
import { harnessDefinitionOf, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GatewayAgentHarness } from "../../shared/session-types.js";
import { scopeOf } from "./scope.js";
import { isSeededHarnessRow } from "./seeded.js";
import { harnessAgentHome, unavailableHarnessNotice } from "./start-target.js";
import {
  type AgentHarnessRow,
  getAgentHarnessOrUnavailable,
  listAgentHarnesses,
  listUnavailableAgentHarnesses,
} from "./store.js";

const log = createSubsystemLogger("agent-harness");

/** The kind a registration's execution is, given whether the agent has a harness row. */
export function registeredExecutionKind(
  runtime: { type?: unknown } | null | undefined,
  isHarnessAgent: boolean,
): AgentExecutionKind | null {
  const declared = resolveAgentExecutionKind(runtime);
  return declared === DEFAULT_AGENT_EXECUTION_KIND && isHarnessAgent ? "acp" : declared;
}

/**
 * The ids of every harness agent, as their rows are keyed, for a listing that
 * classifies many agents at once. Empty, and said, when the rows cannot be
 * read: the listing then shows harness agents as their registrations do.
 */
export function readHarnessAgentIds(): ReadonlySet<string> {
  return new Set(readHarnessAgentRows().keys());
}

/** Every harness agent's row, by agent id, for the roster; none, and said, while the rows cannot be read. */
export function readHarnessAgentRows(): ReadonlyMap<string, AgentHarnessRow> {
  try {
    return new Map(listAgentHarnesses().map((row) => [row.agentId, row]));
  } catch (error) {
    log.warn(
      `the harness agents could not be read, so the roster shows them as ordinary agents: ${formatErrorMessage(error)}`,
    );
    return new Map();
  }
}

/** Plain notices for harness agents whose stored harness this image no longer runs, by agent id. */
export function readUnavailableHarnessNotices(): ReadonlyMap<string, string> {
  try {
    return new Map(
      listUnavailableAgentHarnesses().map((row) => [row.agentId, unavailableHarnessNotice(row.agentId, row.harness)]),
    );
  } catch (error) {
    log.warn(`unavailable harness agents could not be read: ${formatErrorMessage(error)}`);
    return new Map();
  }
}

/** How long one read failure is not said again: the check below runs at every execution boundary. */
const READ_FAILURE_LOG_EVERY_MS = 10 * 60_000;
let readFailureLoggedAt: number | undefined;

/**
 * Whether an agent is a harness agent, known either way, or not readable now
 * (logged, as `isHarnessAgent` logs it). For a caller that must fail closed:
 * `ensureAgentWorkspace` seeds nothing into a home it cannot tell is not a
 * harness agent's (security review of lane H, L4).
 */
export function readHarnessAgentState(agentId: string): "harness" | "ordinary" | "unreadable" {
  try {
    return getAgentHarnessOrUnavailable(agentId) !== undefined ? "harness" : "ordinary";
  } catch (error) {
    logReadFailure(agentId, error);
    return "unreadable";
  }
}

/**
 * Whether an agent is a harness agent. One whose row names a harness this
 * image no longer runs (Pi) still is, so no chat or start runs it as an
 * ordinary agent: each is refused with the notice of why
 * (`start-target.ts`). A row that cannot be read answers no, and is said: the
 * agent is then held to the rules of an ordinary agent, whose tools its
 * registration already narrows to the harness profile's.
 */
export function isHarnessAgent(agentId: string): boolean {
  return readHarnessAgentState(agentId) === "harness";
}

function logReadFailure(agentId: string, error: unknown): void {
  const now = Date.now();
  if (readFailureLoggedAt === undefined || now - readFailureLoggedAt >= READ_FAILURE_LOG_EVERY_MS) {
    readFailureLoggedAt = now;
    log.warn(`whether agent ${agentId} is a harness agent could not be read: ${formatErrorMessage(error)}`);
  }
}

/**
 * What the roster says of a harness agent's harness: its row, less the
 * agent's id, with its home where its sessions start on this installation, and
 * the facts of the harness the pages show (its name and mark, from its
 * definition, so no page keeps a table of harnesses) and whether the agent is
 * one of the two every installation has. On a paired computer its sessions
 * start on that computer, so this installation's path is not given.
 */
export function rosterHarnessOf(row: AgentHarnessRow): GatewayAgentHarness {
  const definition = harnessDefinitionOf(row.harness);
  return {
    id: row.harness,
    displayName: definition?.displayName ?? row.harness,
    ...(definition?.logo ? { logo: definition.logo } : {}),
    ...(definition?.avatarTint ? { avatarTint: definition.avatarTint } : {}),
    seeded: isSeededHarnessRow(row),
    machine: row.machine,
    ...(row.machine === null ? { home: harnessAgentHome(row.agentId) } : {}),
    mayChange: scopeOf(row),
    reach: row.reach,
    readOnly: row.readOnly,
    model: row.model,
    models: [...row.models],
    mcpServers: [...row.mcpServers],
    effort: row.effort,
    routingProfile: row.routingProfile,
    builtInRoutingProfile: definition?.routingProfile ?? row.harness,
    seat: row.seat ? { ...row.seat } : null,
    // Its models come from its own sign-in, never through Arc's endpoint, so the page offers it no routing profile.
    ...(harnessRunsOnOwnSignIn(row.harness) ? { ownSignIn: true as const } : {}),
    ...(row.signInHome ? { signInHome: row.signInHome } : {}),
  };
}
