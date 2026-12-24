/**
 * The hand-over: what a harness agent's harness is told at every session start,
 * resumes included (plan `harness-agents`, decision 6 and part 3; round
 * contract 4). Read fresh from files on every call, never cached, so an edit
 * to any of them reaches the next session.
 *
 * It has two parts. The agent's own: who it is, its home, the site, project
 * and agent instruction files (`ALL-AGENTS.md`, `PROJECT-AGENTS.md`, its
 * `AGENTS.md`), its `ROLE.md`, the machine's notes, how to search, and in
 * words that the starter's extras win and that a repository's own instruction
 * files are read on moving into one. The session's (`hand-over-session.ts`):
 * the manager line when it has a starter, its key files, and the arc's basics
 * or how to report. The whole is led by the host rules, as every harness
 * prompt is.
 *
 * `buildHarnessHandOver` gives the whole, for a client that delivers a system
 * prompt per session (lane B's). Until that lands, today's acpx path carries
 * no system prompt, and its first prompt already carries the host rules and
 * the session's part (`acp/control-plane/harness-mcp.ts`), so that path takes
 * the agent's part alone (`harnessAgentFirstPromptBrief`).
 */

import path from "node:path";
import { getAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import {
  harnessDefinition,
  type HarnessId,
  harnessKeyFileDelivery,
  type HarnessKeyFileDelivery,
} from "../../canon/harnesses/index.js";
import { relativeWithin } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readMachine } from "../../machines/store.js";
import { LOCAL_MACHINE_NAME } from "../../machines/types.js";
import { prependHostRules } from "../../plugins/operator-extensions/first-prompt.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { resolveAgentName } from "../agent-name.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { harnessSessionHasArcMcp } from "../harness-permissions/index.js";
import {
  getDefaultConfig,
  getEffectiveSkillsConfig,
  inferPromptConfigRoleHint,
  readPromptConfig,
} from "../prompt-config/config.js";
import { joinPromptFileBlocks } from "../prompt/file-blocks.js";
import { GATEWAY_UNFENCED_HARNESS_WARNING } from "./gateway-unfenced-warning.js";
import { readHarnessInstructionFiles, readHarnessRole } from "./hand-over-files.js";
import { buildHarnessSessionBrief, harnessSessionBrief } from "./hand-over-session.js";
import { HARNESS_HOME_INSTRUCTIONS_FILE, HARNESS_HOME_ROLE_FILE } from "./home.js";
import { resolveOrdinaryHarnessComputerReach } from "./ordinary-computer-consent.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "./ordinary-eligibility.js";
import { type HarnessAgentTarget, resolveHarnessAgentTarget } from "./start-target.js";
import { defaultAgentHarnessRow } from "./store.js";

const log = createSubsystemLogger("agent-harness");

/**
 * What every harness session is told to do when Arc's tools fail to load
 * (Frank, 1 Dec 2026, after T-137011162840): stop rather than run blind. Owned
 * by the code preamble here rather than `DEFAULT_HARNESS_PRACTICES`, so every
 * installation receives it regardless of whether its `HARNESS-AGENTS.md` was
 * edited, emptied, or left untouched from an earlier release.
 */
export const HARNESS_MISSING_TOOLS_RULE =
  "If Arc's tools you need cannot be loaded (journal, teammate, run notices, memory search), stop before any work and tell whoever started you what is missing, then wait for their instructions. Never carry on without them. If you cannot reach them at all, say so as your answer and end.";

export type HarnessHandOverInput = {
  agentId: string;
  sessionKey: string;
  starterSessionKey?: string;
  cwdSubfolder?: string;
  /** The session's bound harness when it differs from the agent row's default harness. */
  harness?: HarnessId;
  /** Optional paired Sidekick computer when an ordinary agent runs on a machine-signed-in harness. */
  machine?: { name: string; nodeId: string };
  /** Optional runtime config for resolving an ordinary agent's workspace directory. */
  cfg?: PlayerOneConfig;
};

export type HarnessHandOver = {
  cwd: string;
  extraDirs: string[];
  systemPrompt: string;
  inArc: boolean;
  arcSkill: boolean;
};

/** What the hand-over reads besides the agent's own files; the real ones unless a test gives its own. */
export type HarnessHandOverDeps = {
  machineNotes: (machine: string) => string | undefined;
  sessionPart: (params: {
    sessionKey: string;
    starterSessionKey?: string;
    /** Whether the session has Arc's MCP, which its lines about reporting follow. */
    connected: boolean;
    /** How key file paths reach this session (env vars vs prompt header on paired own-process harnesses). */
    keyFileDelivery?: HarnessKeyFileDelivery;
  }) => Promise<string | undefined>;
  hostRules: (prompt: string) => string;
  /**
   * Whether the session has Arc's MCP now (`agents/harness-permissions/arc-mcp.ts`): every harness has it, here and on
   * a paired computer, while its credential lives; a session without it is not told of tools it lacks.
   */
  hasArcMcp: (params: { sessionKey: string }) => boolean;
  /** The agent's name, as every reader shows it (`agents/agent-name.ts`); the agent's own unless a test gives one. */
  agentName?: (agentId: string) => string;
  /** Whether a paired computer advertises `sidekick.process:open-keys`; the live ACP backend's lookup when left out. */
  computerSupportsOpenKeys?: (nodeId: string) => boolean;
};

const DEFAULT_DEPS: HarnessHandOverDeps = {
  machineNotes: (machine) => {
    try {
      return readMachine(machine)?.notes;
    } catch (error) {
      // The notes are one section; a machines list that cannot be read leaves it out.
      log.warn(`the notes of machine ${machine} could not be read for a hand-over: ${formatErrorMessage(error)}`);
      return undefined;
    }
  },
  sessionPart: harnessSessionBrief,
  hostRules: (prompt) => prependHostRules(prompt, getOperatorExtensions().packages),
  hasArcMcp: ({ sessionKey }) => harnessSessionHasArcMcp({ sessionKey }),
  agentName: (agentId) => resolveAgentName({}, agentId),
  computerSupportsOpenKeys: (nodeId) =>
    getAcpRuntimeBackend("arc")?.runtime.computerSupportsOpenKeys?.(nodeId) === true,
};

function recordedHarnessForSession(sessionKey: string): HarnessId | undefined {
  try {
    const entry = readAcpSessionEntry({ sessionKey })?.entry;
    const state = readSessionTarget({ sessionKey, entry });
    return state.status === "valid" && state.target.kind === "harness" ? state.target.harness : undefined;
  } catch {
    return undefined;
  }
}

async function readOrdinaryAgentSkillsNotice(agentId: string, home: string): Promise<string | undefined> {
  try {
    const promptConfig = (await readPromptConfig(home)) ?? getDefaultConfig(inferPromptConfigRoleHint({ agentId }));
    const effective = getEffectiveSkillsConfig(promptConfig, agentId, false);
    const names = [...new Set([...effective.forceLoaded, ...effective.hinted])].filter(
      (name) => !name.startsWith("nano-"),
    );
    const listed = names.length > 0 ? ` Your configured Arc skills include: ${names.join(", ")}.` : "";
    return [
      "## Arc skills in this harness session",
      "",
      `This coding harness does not automatically preload Arc skills.${listed} Use \`skills_load\` or \`skills_search\` through the Player One MCP whenever you need a skill.`,
    ].join("\n");
  } catch {
    return [
      "## Arc skills in this harness session",
      "",
      "This coding harness does not automatically preload Arc skills. Use `skills_load` or `skills_search` through the Player One MCP whenever you need a skill.",
    ].join("\n");
  }
}

function buildOrdinaryHandOverTarget(params: {
  agentId: string;
  harness: HarnessId;
  cwdSubfolder?: string;
  machine?: { name: string; nodeId: string };
  cfg?: PlayerOneConfig;
}): HarnessAgentTarget {
  const cfg = params.cfg ?? loadConfig();
  const home = resolveAgentWorkspaceDir(cfg, params.agentId);
  const raw = params.cwdSubfolder?.trim();
  const candidate = raw ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw)) : home;
  const cwd = relativeWithin(home, candidate, { realpath: false }) ? candidate : home;
  const reach = params.machine
    ? resolveOrdinaryHarnessComputerReach({
        agentId: params.agentId,
        nodeId: params.machine.nodeId,
        harness: params.harness,
      })
    : "folder";
  return {
    agentId: params.agentId,
    harness: params.harness,
    home,
    cwd,
    machine: params.machine ?? null,
    row: {
      ...defaultAgentHarnessRow(params.agentId, params.harness),
      machine: params.machine?.name ?? null,
      reach,
    },
  };
}

/** The whole hand-over, for a session's system prompt. */
export async function buildHarnessHandOver(
  input: HarnessHandOverInput,
  deps: HarnessHandOverDeps = DEFAULT_DEPS,
): Promise<HarnessHandOver> {
  const resolved = resolveHarnessAgentTarget({ agentId: input.agentId, folder: input.cwdSubfolder });
  let target: HarnessAgentTarget;
  let ordinaryAgent = false;
  if (resolved.kind === "none") {
    const effectiveHarness = input.harness ?? recordedHarnessForSession(input.sessionKey);
    const placeKind = input.machine ? "sidekick" : "gateway";
    if (
      !effectiveHarness ||
      !isOrdinaryAgentAuthorizedForHarnessTarget({
        agentId: input.agentId,
        harness: effectiveHarness,
        placeKind,
        ...(input.machine ? { nodeId: input.machine.nodeId } : {}),
        ...(input.cfg ? { cfg: input.cfg } : {}),
      })
    ) {
      throw new Error(`${input.agentId} is no harness agent, so it has no hand-over`);
    }
    ordinaryAgent = true;
    target = buildOrdinaryHandOverTarget({
      agentId: input.agentId,
      harness: effectiveHarness,
      cwdSubfolder: input.cwdSubfolder,
      machine: input.machine,
      cfg: input.cfg,
    });
  } else if (resolved.kind === "refused") {
    throw new Error(resolved.error);
  } else {
    const effectiveHarness = input.harness ?? recordedHarnessForSession(input.sessionKey) ?? resolved.target.harness;
    target =
      effectiveHarness === resolved.target.harness
        ? resolved.target
        : { ...resolved.target, harness: effectiveHarness };
  }
  const connected = deps.hasArcMcp({ sessionKey: input.sessionKey });
  const openKeys =
    target.machine !== null
      ? (deps.computerSupportsOpenKeys ?? DEFAULT_DEPS.computerSupportsOpenKeys)?.(target.machine.nodeId) === true
      : false;
  const keyFileDelivery = harnessKeyFileDelivery({
    harness: target.harness,
    onComputer: target.machine !== null,
    openKeys,
  });
  const [agentPart, sessionDetails] = await Promise.all([
    buildHarnessAgentBrief(target, input.sessionKey, deps, connected, ordinaryAgent),
    deps.sessionPart === harnessSessionBrief
      ? buildHarnessSessionBrief({
          sessionKey: input.sessionKey,
          starterSessionKey: input.starterSessionKey,
          connected,
          keyFileDelivery,
        })
      : deps
          .sessionPart({
            sessionKey: input.sessionKey,
            starterSessionKey: input.starterSessionKey,
            connected,
            keyFileDelivery,
          })
          .then((brief) => ({ brief, inArc: false, arcSkill: false })),
  ]);
  const sessionPart = sessionDetails.brief;
  return {
    cwd: target.cwd,
    // Its home is open to it from a folder inside, so it can read and update its own files. On a paired
    // computer its home here is not there, and the transport starts it in its home on that computer (lane B).
    extraDirs: target.machine !== null || target.cwd === target.home ? [] : [target.home],
    systemPrompt: deps.hostRules(joinPromptFileBlocks([agentPart, ...(sessionPart ? [sessionPart] : [])])),
    inArc: sessionDetails.inArc,
    arcSkill: sessionDetails.arcSkill,
  };
}

/**
 * The agent's part alone, for today's first prompt, which carries the rest
 * already. Undefined for a session whose agent is no harness agent, so the
 * caller can ask for every harness session; the folder is the one the
 * session's metadata records, when that is inside the home.
 */
export async function harnessAgentFirstPromptBrief(
  params: { sessionKey: string },
  deps: HarnessHandOverDeps = DEFAULT_DEPS,
): Promise<string | undefined> {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  // Asked on every harness session's first prompt: a read that fails leaves
  // the prompt as it was rather than fail the session's start.
  try {
    const resolved = resolveHarnessAgentTarget({ agentId });
    if (resolved.kind !== "target") {
      return undefined;
    }
    const { home } = resolved.target;
    const entry = readAcpSessionEntry({ sessionKey: params.sessionKey })?.entry;
    const cwd = entry?.acp?.cwd;
    const inHome = cwd && relativeWithin(home, cwd, { realpath: false }) ? cwd : home;
    const state = readSessionTarget({ sessionKey: params.sessionKey, entry });
    const sessionHarness =
      state.status === "valid" && state.target.kind === "harness" ? state.target.harness : resolved.target.harness;
    const target = { ...resolved.target, harness: sessionHarness, cwd: inHome };
    return await buildHarnessAgentBrief(
      target,
      params.sessionKey,
      deps,
      deps.hasArcMcp({ sessionKey: params.sessionKey }),
    );
  } catch (error) {
    log.warn(`evt=harness_hand_over_failed session=${params.sessionKey} error=${formatErrorMessage(error)}`);
    return undefined;
  }
}

async function buildHarnessAgentBrief(
  target: HarnessAgentTarget,
  sessionKey: string,
  deps: HarnessHandOverDeps,
  connected: boolean,
  ordinaryAgent = false,
): Promise<string> {
  const harnessName = harnessDefinition(target.harness).displayName;
  const name = (deps.agentName ?? DEFAULT_DEPS.agentName)?.(target.agentId) ?? target.agentId;
  const where =
    target.cwd === target.home
      ? "This session starts there."
      : `This session starts in \`${target.cwd}\`, inside it, and your home is open to you as well.`;
  const home =
    target.machine === null
      ? [
          `Your home is \`${target.home}\`: every session of yours starts there, and it holds your own instructions below and the work you keep. ${where}`,
          `Your standing instructions are the ${HARNESS_HOME_INSTRUCTIONS_FILE} and ${HARNESS_HOME_ROLE_FILE} in your home, read at the start of every session; edit them to change what you are told each time.`,
          "Clone a repository or make a worktree inside your home to work on it.",
        ]
      : [
          `You run on ${target.machine.name}, a computer paired with this installation through Sidekick. Every session of yours starts in your home on ${target.machine.name}, which holds the work you keep. The instructions below come from this installation and are not files on that computer.`,
          `Clone a repository or make a worktree inside your home on ${target.machine.name} to work on it.`,
        ];
  const [instructions, role, skillsNotice] = await Promise.all([
    readHarnessInstructionFiles(target, sessionKey, { ordinaryAgent }),
    readHarnessRole(target, { ordinaryAgent }),
    ordinaryAgent ? readOrdinaryAgentSkillsNotice(target.agentId, target.home) : Promise.resolve(undefined),
  ]);
  const notes = deps.machineNotes(target.row.machine ?? LOCAL_MACHINE_NAME)?.trim();
  const gatewayUnfencedNotice =
    target.machine === null && (ordinaryAgent || target.row.reach === "folder")
      ? `## Unfenced gateway host notice\n\n${GATEWAY_UNFENCED_HARNESS_WARNING}`
      : undefined;
  return joinPromptFileBlocks([
    [
      `# You are ${name}, an Arc agent running on ${harnessName}`,
      "",
      // Who it is in Arc, and how it reaches the rest of Arc (Frank, 21 Nov: "teammate needs to be something they use").
      // Its harness's own messaging between its sessions stays its own (Frank, 21 Nov), so the line names both.
      `This session is one of your chats in Arc, as agent \`${target.agentId}\`.${
        connected
          ? " You reach Arc's existing agents and chats with `teammate_send` on the Player One MCP (load `teammate` with `tools_load` only when you need to start a new chat); your harness's own messaging, where it has one, reaches only its own sessions."
          : ""
      }`,
      ...home,
      "When you move into a repository, read its own instruction files (such as AGENTS.md or CLAUDE.md) and follow them; Arc never writes those files for you.",
      HARNESS_MISSING_TOOLS_RULE,
      // Searching and the journal are the session part's (`HARNESS_JOURNAL_SEARCH_BRIEF`), said once there.
      "What your starter or the person writes to you comes after these instructions, and where the two differ, theirs wins.",
    ].join("\n"),
    ...(gatewayUnfencedNotice ? [gatewayUnfencedNotice] : []),
    ...(skillsNotice ? [skillsNotice] : []),
    instructions,
    ...(role ? [role] : []),
    ...(notes ? [`## This machine\n\n${notes}`] : []),
  ]);
}
