/**
 * The three persistent operator instruction scopes, rendered into every
 * ordinary agent's prompt in a locked order:
 *
 *   1. `ALL-AGENTS.md`     -- every agent on this Player One site
 *   2. `PROJECT-AGENTS.md` -- every agent and chat in the current Project
 *   3. `AGENTS.md`         -- this agent only
 *
 * Every scope renders its heading and resolved file path even when the file
 * does not exist, so an agent asked to record a standing rule finds the right
 * file without being told a path: its own AGENTS.md it writes, and a shared
 * one it asks the operator to change through the `instructions` tool, since
 * the file tools refuse those (Frank, 22 Nov 2026). Only real content is
 * injected: a missing or comment-only file costs its heading line and nothing
 * more.
 *
 * Paths come from the runtime's exact resolvers. Nothing here rebuilds a path
 * from the state dir, a project name, a Workspace pointer or UI state.
 */

import * as fs from "fs/promises";
import * as nodePath from "path";
import {
  describeInstructionPromptCutForAgent,
  fitInstructionToPrompt,
  INSTRUCTION_PROMPT_MAX_CHARS,
  type InstructionPromptCut,
  logInstructionPromptCut,
} from "../../instructions/prompt-limit.js";
import {
  AGENT_INSTRUCTIONS_FILENAME,
  ALL_AGENTS_FILENAME,
  HARNESS_AGENTS_FILENAME,
  PROJECT_AGENTS_FILENAME,
  hasMeaningfulInstructionContent,
  type HeldInstructionRead,
  readInstructionFileHeldByPath,
  resolveAllAgentsFilePath,
  resolveHarnessAgentsFilePath,
  resolveProjectAgentsFilePath,
} from "../../instructions/store.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { resolveAgentPromptBlocks } from "../agent-profiles/resolve.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { joinPromptFileBlocks } from "../prompt/file-blocks.js";

/**
 * Render ceiling per scope, owned by `instructions/prompt-limit.ts`. Writes
 * through the runtime service are already capped at the same number of bytes;
 * this is the backstop for a file written straight to disk.
 */
export const INSTRUCTION_RENDER_MAX_CHARS = INSTRUCTION_PROMPT_MAX_CHARS;

/**
 * Whether this agent gets the site → project → agent instruction hierarchy.
 *
 * The prompt builder renders the hierarchy, and the `agent:bootstrap` hook
 * strips `AGENTS.md` from the native bootstrap list for exactly the same
 * agents, so the two MUST agree: if the builder renders while the hook keeps,
 * `AGENTS.md` is injected twice; if the hook strips while the builder skips,
 * an excluded agent loses its own instructions entirely. One predicate, so
 * they cannot drift.
 *
 * Excluded:
 *   - sandboxed (jailed) agents, whose operating contract is the sandbox
 *     kernel plus their own `AGENTS.md`, and which must not be handed
 *     host-side instructions or their filesystem locations.
 *   - engram, which runs on a runtime-owned prompt boundary.
 *
 * Passthrough never reaches either call site: its base prompt is suppressed
 * upstream.
 */
export function rendersInstructionHierarchy(params: { agentId: string; sandboxed: boolean }): boolean {
  return (
    !params.sandboxed &&
    params.agentId !== ENGRAM_AGENT_ID &&
    // The agent's profile may leave the site and project scopes out
    // (agents/agent-profiles/); every shipped profile keeps them.
    resolveAgentPromptBlocks(params.agentId).instructionFiles
  );
}

export type InstructionScopeRender = {
  fileName: string;
  heading: string;
  scopeNote: string;
  filePath: string;
  present: boolean;
  truncated: boolean;
  /** What the prompt left out of this file, when it was over the limit. */
  cut?: InstructionPromptCut | null;
  /** How the file is read in a held read when not through its own folder (the agent's file, in a harness's home). */
  read?: InstructionScopeReader;
};

/** A file read through a held handle, at most `maxBytes` of it (`instructions/store.ts`). */
export type InstructionScopeReader = (maxBytes: number) => Promise<HeldInstructionRead> | HeldInstructionRead;

export type PersistentInstructionsResult = {
  text: string;
  scopes: InstructionScopeRender[];
};

/**
 * The file as the prompt carries it. A file over the limit is never cut
 * silently (#859): the gateway log says so once per file size, and the caller
 * tells the agent where the cut is.
 */
function fitForPrompt(scope: { fileName: string; filePath: string }, content: string) {
  const fitted = fitInstructionToPrompt(scope.fileName, content);
  if (fitted.cut) {
    logInstructionPromptCut(scope.filePath, scope.fileName, fitted.cut);
  }
  return fitted;
}

/**
 * Read one instruction file fresh on every turn, deliberately bypassing the
 * shared prompt file cache.
 *
 * These three files are the operator's standing instructions, so a stale read
 * silently drops a rule they just wrote. They are also written from outside any
 * cache-invalidation path -- an agent's own `edit`/`write`, an SSH session, a
 * restore -- so no flush-on-write hook could cover every writer, and a
 * stat-validated cache still has a narrow hole when two writes land in the same
 * timestamp tick at the same byte length. Three small reads per prompt build is
 * a rounding error next to the skill and bootstrap reads that surround it, so
 * correctness wins outright here.
 */
type ScopeRead = { exists: boolean; content: string | null; tooLarge?: number };

/**
 * One scope's file. By its path for an Arc agent's prompt; for a held read
 * (`heldMaxBytes`, the harness hand-over) through one handle that follows no
 * link, and a file over the cap is reported, never read.
 */
async function readScope(
  spec: { filePath: string; fileName: string; read?: InstructionScopeReader },
  heldMaxBytes?: number,
): Promise<ScopeRead> {
  let raw: string;
  try {
    if (heldMaxBytes === undefined) {
      raw = await fs.readFile(spec.filePath, "utf-8");
    } else {
      const held = spec.read
        ? await spec.read(heldMaxBytes)
        : await readInstructionFileHeldByPath(spec.filePath, heldMaxBytes);
      if (held.kind === "none") {
        return { exists: false, content: null };
      }
      if (held.kind === "too_large") {
        return { exists: true, content: null, tooLarge: held.bytes };
      }
      raw = held.text;
    }
  } catch {
    return { exists: false, content: null };
  }
  const fileName = spec.fileName;
  const trimmed = raw.trim();
  const meaningful = trimmed.length > 0 && hasMeaningfulInstructionContent(fileName, trimmed);
  return { exists: true, content: meaningful ? trimmed : null };
}

function renderScope(
  scope: InstructionScopeRender,
  read: ScopeRead,
): { block: string; render: InstructionScopeRender } {
  const lines = [`## ${scope.heading}`, "", scope.scopeNote];
  if (read.content) {
    const { content: rendered, cut } = fitForPrompt(scope, read.content);
    lines.push(`File: \`${scope.filePath}\``);
    if (cut) {
      // Said before the text, so the agent reads the file knowing it is not whole.
      lines.push(describeInstructionPromptCutForAgent(scope.fileName, cut));
    }
    lines.push("", rendered);
    return { block: lines.join("\n"), render: { ...scope, present: true, truncated: Boolean(cut), cut } };
  }
  // A file that exists but holds only comments or its own title adds nothing to
  // the prompt, so say it is empty rather than claiming it does not exist.
  const state = read.exists ? "currently empty" : "not created yet";
  // A shared file changes only on the operator's yes (Frank, 22 Nov 2026): the file tools refuse it.
  const how =
    scope.fileName === AGENT_INSTRUCTIONS_FILENAME
      ? "Write to it only for a standing rule this whole scope needs on every turn."
      : "Change it only for a standing rule this whole scope needs on every turn, through instructions(action=edit), which asks the operator on a card.";
  lines.push(`File: \`${scope.filePath}\` — ${state}. ${how}`);
  return { block: lines.join("\n"), render: { ...scope, present: false, truncated: false } };
}

/**
 * Build the site → project → agent instruction section.
 *
 * `sessionKey` resolves the Project through the authoritative chat-to-project
 * relation on every turn, so a chat moved between Projects picks up its
 * destination's file on the next turn. With no session key, or when the lookup
 * fails, the Project scope is omitted rather than guessed.
 */
export async function buildPersistentInstructionsSection(params: {
  sessionKey: string;
  workspaceDir: string;
  includeAgentScope: boolean;
}): Promise<PersistentInstructionsResult> {
  // Resolve every scope first, then read them in one concurrent batch. The
  // three reads are independent, so serialising them would add two avoidable
  // round-trips to the hot prompt-build path.
  const specs = resolveInstructionScopeSpecs(params);
  const contents = await Promise.all(specs.map((spec) => readScope(spec)));
  const rendered = specs.map((spec, index) => renderScope(spec, contents[index] ?? { exists: false, content: null }));

  return {
    // Same rule between files as the bootstrap and force-loaded blocks use, so
    // an agent reads one boundary convention across the whole prompt.
    text: joinPromptFileBlocks(rendered.map((entry) => entry.block)),
    scopes: rendered.map((entry) => entry.render),
  };
}

/**
 * The instruction scopes that hold something, with their text, for a surface
 * that is not this prompt: a fast-voice call's OpenAI Realtime session carries
 * the same standing instructions without the file paths and write guidance,
 * which only an agent with file tools can use.
 */
export async function readPresentInstructionScopes(params: {
  sessionKey: string;
  workspaceDir: string;
  includeAgentScope: boolean;
  /** The practices every harness agent is handed (`HARNESS-AGENTS.md`), after the site file: a harness agent's hand-over only. */
  includeHarnessScope?: boolean;
  /**
   * Read every file through one handle that follows no link, and leave out
   * one over this many bytes, saying so (`tooLarge`): the harness hand-over
   * (security review of lane H, L8).
   */
  heldMaxBytes?: number;
  /**
   * How the agent's own AGENTS.md is held when not through its folder: a
   * harness agent's home is agent-writable, so its hand-over reads through the
   * held home (`agent-harness/home-files.ts`).
   */
  agentScopeReader?: InstructionScopeReader;
}): Promise<PresentInstructionScope[]> {
  const specs = resolveInstructionScopeSpecs(params);
  const contents = await Promise.all(specs.map((spec) => readScope(spec, params.heldMaxBytes)));
  return specs.flatMap((spec, index) => {
    const tooLarge = contents[index]?.tooLarge;
    if (tooLarge !== undefined) {
      const { fileName, heading, scopeNote, filePath } = spec;
      return [{ fileName, heading, scopeNote, filePath, content: "", cut: null, tooLarge }];
    }
    const content = contents[index]?.content;
    if (!content) {
      return [];
    }
    const fitted = fitForPrompt(spec, content);
    return [
      {
        fileName: spec.fileName,
        heading: spec.heading,
        scopeNote: spec.scopeNote,
        filePath: spec.filePath,
        content: fitted.content,
        cut: fitted.cut ?? null,
      },
    ];
  });
}

/**
 * An instruction file with something in it: one that is missing, empty, or
 * holds only whitespace, comments or its own title (`hasMeaningfulInstructionContent`)
 * is not one.
 */
export type PresentInstructionScope = {
  fileName: string;
  heading: string;
  scopeNote: string;
  filePath: string;
  content: string;
  /** What the prompt left out of the file, when it was over the limit. */
  cut: InstructionPromptCut | null;
  /** Its size in bytes when a held read left it out for being over the cap; its content is then empty. */
  tooLarge?: number;
};

function resolveInstructionScopeSpecs(params: {
  sessionKey: string;
  workspaceDir: string;
  includeAgentScope: boolean;
  includeHarnessScope?: boolean;
  agentScopeReader?: InstructionScopeReader;
}): InstructionScopeRender[] {
  const specs: InstructionScopeRender[] = [];

  try {
    specs.push({
      fileName: ALL_AGENTS_FILENAME,
      heading: `${ALL_AGENTS_FILENAME} — Site-wide instructions`,
      scopeNote: "Applies to every agent on this Arc site.",
      filePath: resolveAllAgentsFilePath(),
      present: false,
      truncated: false,
    });
  } catch (err) {
    console.warn(`[instructions] site scope unavailable: ${(err as Error).message}`);
  }

  if (params.includeHarnessScope) {
    try {
      specs.push({
        fileName: HARNESS_AGENTS_FILENAME,
        heading: `${HARNESS_AGENTS_FILENAME} — Practices for every harness agent`,
        scopeNote: "Applies to every harness agent on this Arc site.",
        filePath: resolveHarnessAgentsFilePath(),
        present: false,
        truncated: false,
      });
    } catch (err) {
      console.warn(`[instructions] harness practices unavailable: ${(err as Error).message}`);
    }
  }

  if (params.sessionKey) {
    try {
      const projectId = getSessionProjectId(params.sessionKey);
      const filePath = resolveProjectAgentsFilePath(projectId);
      const projectName = getProject(projectId)?.name ?? projectId;
      specs.push({
        fileName: PROJECT_AGENTS_FILENAME,
        heading: `${PROJECT_AGENTS_FILENAME} — Project instructions`,
        scopeNote: `Applies to every agent and chat in the project "${projectName}".`,
        filePath,
        present: false,
        truncated: false,
      });
    } catch (err) {
      // Fail closed to site-only rather than leaking another Project's file.
      console.warn(`[instructions] project scope unavailable: ${(err as Error).message}`);
    }
  }

  if (params.includeAgentScope && params.workspaceDir) {
    specs.push({
      fileName: AGENT_INSTRUCTIONS_FILENAME,
      heading: `${AGENT_INSTRUCTIONS_FILENAME} — Agent instructions`,
      scopeNote: "Applies to you alone.",
      filePath: nodePath.join(params.workspaceDir, AGENT_INSTRUCTIONS_FILENAME),
      present: false,
      truncated: false,
      ...(params.agentScopeReader ? { read: params.agentScopeReader } : {}),
    });
  }

  return specs;
}
