/**
 * The three persistent operator instruction scopes, rendered into every
 * ordinary agent's prompt in a locked order:
 *
 *   1. `ALL-AGENTS.md`     -- every agent on this Easy site
 *   2. `PROJECT-AGENTS.md` -- every agent and chat in the current Project
 *   3. `AGENTS.md`         -- this agent only
 *
 * Every scope renders its heading and resolved file path even when the file
 * does not exist, so an agent asked to record a standing rule can write the
 * right file without being told a path. Only real content is injected: a
 * missing or comment-only file costs its heading line and nothing more.
 *
 * Paths come from the runtime's exact resolvers. Nothing here rebuilds a path
 * from the state dir, a project name, a Workspace pointer or UI state.
 */

import * as fs from "fs/promises";
import * as nodePath from "path";
import {
  AGENT_INSTRUCTIONS_FILENAME,
  ALL_AGENTS_FILENAME,
  PROJECT_AGENTS_FILENAME,
  hasMeaningfulInstructionContent,
  resolveAllAgentsFilePath,
  resolveProjectAgentsFilePath,
} from "../../instructions/store.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { joinPromptFileBlocks } from "../prompt/file-blocks.js";

/**
 * Render ceiling per scope. Writes through the runtime service are already
 * capped at the same number of bytes; this is the backstop for a file written
 * straight to disk. It matches the per-file bootstrap cap so one instruction
 * file can never dominate the injected-context budget.
 */
export const INSTRUCTION_RENDER_MAX_CHARS = 20_000;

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
  return !params.sandboxed && params.agentId !== ENGRAM_AGENT_ID;
}

const HEAD_RATIO = 0.7;
const TAIL_RATIO = 0.2;

export type InstructionScopeRender = {
  fileName: string;
  heading: string;
  scopeNote: string;
  filePath: string;
  present: boolean;
  truncated: boolean;
};

export type PersistentInstructionsResult = {
  text: string;
  scopes: InstructionScopeRender[];
};

function truncateForPrompt(
  fileName: string,
  content: string,
): {
  content: string;
  truncated: boolean;
} {
  if (content.length <= INSTRUCTION_RENDER_MAX_CHARS) {
    return { content, truncated: false };
  }
  const headChars = Math.floor(INSTRUCTION_RENDER_MAX_CHARS * HEAD_RATIO);
  const tailChars = Math.floor(INSTRUCTION_RENDER_MAX_CHARS * TAIL_RATIO);
  const marker = `\n\n…(truncated ${fileName}: kept ${headChars}+${tailChars} chars of ${content.length}; shorten the file)…\n\n`;
  return {
    content: `${content.slice(0, headChars)}${marker}${content.slice(-tailChars)}`,
    truncated: true,
  };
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
type ScopeRead = { exists: boolean; content: string | null };

async function readScope(filePath: string, fileName: string): Promise<ScopeRead> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch {
    return { exists: false, content: null };
  }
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
    const { content: rendered, truncated } = truncateForPrompt(scope.fileName, read.content);
    lines.push(`File: \`${scope.filePath}\``, "", rendered);
    return { block: lines.join("\n"), render: { ...scope, present: true, truncated } };
  }
  // A file that exists but holds only comments or its own title adds nothing to
  // the prompt, so say it is empty rather than claiming it does not exist.
  const state = read.exists ? "currently empty" : "not created yet";
  lines.push(
    `File: \`${scope.filePath}\` — ${state}. Write to it only for a standing rule this whole scope needs on every turn.`,
  );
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
  const contents = await Promise.all(specs.map((spec) => readScope(spec.filePath, spec.fileName)));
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
}): Promise<Array<{ fileName: string; heading: string; content: string }>> {
  const specs = resolveInstructionScopeSpecs(params);
  const contents = await Promise.all(specs.map((spec) => readScope(spec.filePath, spec.fileName)));
  return specs.flatMap((spec, index) => {
    const content = contents[index]?.content;
    return content
      ? [{ fileName: spec.fileName, heading: spec.heading, content: truncateForPrompt(spec.fileName, content).content }]
      : [];
  });
}

function resolveInstructionScopeSpecs(params: {
  sessionKey: string;
  workspaceDir: string;
  includeAgentScope: boolean;
}): InstructionScopeRender[] {
  const specs: InstructionScopeRender[] = [];

  try {
    specs.push({
      fileName: ALL_AGENTS_FILENAME,
      heading: `${ALL_AGENTS_FILENAME} — Site-wide instructions`,
      scopeNote: "Applies to every agent on this Easy site.",
      filePath: resolveAllAgentsFilePath(),
      present: false,
      truncated: false,
    });
  } catch (err) {
    console.warn(`[instructions] site scope unavailable: ${(err as Error).message}`);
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
    });
  }

  return specs;
}
