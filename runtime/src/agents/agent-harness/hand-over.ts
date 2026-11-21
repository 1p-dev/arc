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

import fs from "node:fs/promises";
import path from "node:path";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { type HarnessId, harnessDefinition } from "../../canon/harnesses/index.js";
import { relativeWithin } from "../../canon/paths.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { describeInstructionPromptCutForAgent, fitInstructionToPrompt } from "../../instructions/prompt-limit.js";
import { hasMeaningfulInstructionContent } from "../../instructions/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readMachine } from "../../machines/store.js";
import { LOCAL_MACHINE_NAME } from "../../machines/types.js";
import { prependHostRules } from "../../plugins/operator-extensions/first-prompt.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveAgentName } from "../agent-name.js";
import { harnessSessionHasArcMcp } from "../harness-permissions/index.js";
import { readPresentInstructionScopes } from "../prompt-config/instruction-files.js";
import { joinPromptFileBlocks } from "../prompt/file-blocks.js";
import { harnessSessionBrief } from "./hand-over-session.js";
import { HARNESS_HOME_INSTRUCTIONS_FILE, HARNESS_HOME_ROLE_FILE } from "./home.js";
import { type HarnessAgentTarget, resolveHarnessAgentTarget } from "./start-target.js";

const log = createSubsystemLogger("agent-harness");

export type HarnessHandOverInput = {
  agentId: string;
  sessionKey: string;
  starterSessionKey?: string;
  cwdSubfolder?: string;
};

export type HarnessHandOver = { cwd: string; extraDirs: string[]; systemPrompt: string };

/** What the hand-over reads besides the agent's own files; the real ones unless a test gives its own. */
export type HarnessHandOverDeps = {
  machineNotes: (machine: string) => string | undefined;
  sessionPart: (params: {
    sessionKey: string;
    starterSessionKey?: string;
    /** Whether the session has Arc's MCP, which its lines about reporting follow. */
    connected: boolean;
  }) => Promise<string | undefined>;
  hostRules: (prompt: string) => string;
  /**
   * Whether the session has Arc's MCP where it runs (`acp/harness-client/arc-mcp.ts`): Kimi Code, OpenCode and Pi
   * have none on a paired computer, nor Pi on its own login, so they are not told of tools they lack.
   */
  hasArcMcp: (params: { sessionKey: string; harness: HarnessId; onComputer: boolean }) => boolean;
  /** The agent's name, as every reader shows it (`agents/agent-name.ts`); the agent's own unless a test gives one. */
  agentName?: (agentId: string) => string;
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
  hasArcMcp: ({ sessionKey, harness, onComputer }) =>
    harnessSessionHasArcMcp({ sessionKey, definition: harnessDefinition(harness), onComputer }),
  agentName: (agentId) => resolveAgentName({}, agentId),
};

/** Whether the target's session has Arc's MCP. */
function targetHasArcMcp(target: HarnessAgentTarget, sessionKey: string, deps: HarnessHandOverDeps): boolean {
  return deps.hasArcMcp({ sessionKey, harness: target.harness, onComputer: target.machine !== null });
}

/** The whole hand-over, for a session's system prompt. */
export async function buildHarnessHandOver(
  input: HarnessHandOverInput,
  deps: HarnessHandOverDeps = DEFAULT_DEPS,
): Promise<HarnessHandOver> {
  const target = harnessTargetOrThrow(input.agentId, input.cwdSubfolder);
  const connected = targetHasArcMcp(target, input.sessionKey, deps);
  const [agentPart, sessionPart] = await Promise.all([
    buildHarnessAgentBrief(target, input.sessionKey, deps, connected),
    deps.sessionPart({ sessionKey: input.sessionKey, starterSessionKey: input.starterSessionKey, connected }),
  ]);
  return {
    cwd: target.cwd,
    // Its home is open to it from a folder inside, so it can read and update its own files. On a paired
    // computer its home here is not there, and the transport starts it in its home on that computer (lane B).
    extraDirs: target.machine !== null || target.cwd === target.home ? [] : [target.home],
    systemPrompt: deps.hostRules(joinPromptFileBlocks([agentPart, ...(sessionPart ? [sessionPart] : [])])),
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
    const cwd = readAcpSessionEntry({ sessionKey: params.sessionKey })?.entry?.acp?.cwd;
    const inHome = cwd && relativeWithin(home, cwd, { realpath: false }) ? cwd : home;
    const target = { ...resolved.target, cwd: inHome };
    return await buildHarnessAgentBrief(
      target,
      params.sessionKey,
      deps,
      targetHasArcMcp(target, params.sessionKey, deps),
    );
  } catch (error) {
    log.warn(`evt=harness_hand_over_failed session=${params.sessionKey} error=${formatErrorMessage(error)}`);
    return undefined;
  }
}

function harnessTargetOrThrow(agentId: string, folder: string | undefined): HarnessAgentTarget {
  const resolved = resolveHarnessAgentTarget({ agentId, folder });
  if (resolved.kind === "none") {
    throw new Error(`${agentId} is no harness agent, so it has no hand-over`);
  }
  if (resolved.kind === "refused") {
    throw new Error(resolved.error);
  }
  return resolved.target;
}

async function buildHarnessAgentBrief(
  target: HarnessAgentTarget,
  sessionKey: string,
  deps: HarnessHandOverDeps,
  connected: boolean,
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
  const [instructions, role] = await Promise.all([
    readInstructions(target, sessionKey),
    readRole(target.home, { withPath: target.machine === null }),
  ]);
  const notes = deps.machineNotes(target.row.machine ?? LOCAL_MACHINE_NAME)?.trim();
  return joinPromptFileBlocks([
    [
      `# You are ${name}, an Arc agent running on ${harnessName}`,
      "",
      // Who it is in Arc, and how it reaches the rest of Arc (Frank, 21 Nov: "teammate needs to be something they use").
      // Its harness's own messaging between its sessions stays its own (Frank, 21 Nov), so the line names both.
      `This session is one of your chats in Arc, as agent \`${target.agentId}\`.${
        connected
          ? " You reach Arc's other agents and chats with `teammate` on the Player One MCP; your harness's own messaging, where it has one, reaches only its own sessions."
          : ""
      }`,
      ...home,
      "When you move into a repository, read its own instruction files (such as AGENTS.md or CLAUDE.md) and follow them; Arc never writes those files for you.",
      "What your starter or the person writes to you comes after these instructions, and where the two differ, theirs wins.",
      ...(connected
        ? [
            "Before each new step, search with `context_search` on the Player One MCP: it finds what this installation knows.",
          ]
        : []),
    ].join("\n"),
    instructions,
    ...(role ? [role] : []),
    ...(notes ? [`## This machine\n\n${notes}`] : []),
  ]);
}

/**
 * The site, harness-practices (`HARNESS-AGENTS.md`, the one file the operator
 * edits for every harness agent: `practices.ts`), project and agent
 * instruction files that have something in them.
 * One that is missing, empty, or holds only whitespace or comments leaves no
 * section, no heading and no path (Frank, 21 Nov 2026: "make sure they're
 * checked for being blank (or just comments) and ignored if so"), by the one
 * check every instruction file is read with (`hasMeaningfulInstructionContent`,
 * through `readPresentInstructionScopes`). On a paired computer their text
 * alone: their paths are not on that computer, so a harness there can neither
 * read nor write them (lane B).
 */
async function readInstructions(target: HarnessAgentTarget, sessionKey: string): Promise<string> {
  const present = await readPresentInstructionScopes({
    sessionKey,
    workspaceDir: target.home,
    includeAgentScope: true,
    includeHarnessScope: true,
  });
  const withPath = target.machine === null;
  return joinPromptFileBlocks(
    present.map((file) =>
      [
        `## ${file.heading}`,
        "",
        ...(withPath
          ? [
              file.scopeNote,
              `File: \`${file.filePath}\``,
              ...(file.cut ? [describeInstructionPromptCutForAgent(file.fileName, file.cut)] : []),
              "",
            ]
          : []),
        file.content,
      ].join("\n"),
    ),
  );
}

/** ROLE.md as the prompt carries it, or nothing when it is missing or holds nothing (the same check); its path only where the harness can reach it. */
async function readRole(home: string, options: { withPath: boolean }): Promise<string | undefined> {
  const filePath = path.join(home, HARNESS_HOME_ROLE_FILE);
  let raw: string;
  try {
    raw = (await fs.readFile(filePath, "utf8")).trim();
  } catch {
    return undefined;
  }
  if (!hasMeaningfulInstructionContent(HARNESS_HOME_ROLE_FILE, raw)) {
    return undefined;
  }
  const { content } = fitInstructionToPrompt(HARNESS_HOME_ROLE_FILE, raw);
  const where = options.withPath ? `File: \`${filePath}\`\n\n` : "";
  return `## ${HARNESS_HOME_ROLE_FILE} — Your role\n\n${where}${content}`;
}
