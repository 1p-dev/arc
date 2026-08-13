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
 * Paths come from the gateway's exact resolvers. Nothing here rebuilds a path
 * from the state dir, a project name, a Workspace pointer or UI state.
 */

import * as nodePath from "path";
import {
  AGENT_INSTRUCTIONS_FILENAME,
  ALL_AGENTS_FILENAME,
  PROJECT_AGENTS_FILENAME,
  getProject,
  getSessionProjectId,
  hasMeaningfulInstructionContent,
  resolveAllAgentsFilePath,
  resolveProjectAgentsFilePath,
} from "./projects.js";
import { readFileCached } from "./file-cache.js";

/**
 * Render ceiling per scope. Writes through the gateway service are already
 * capped at the same number of bytes; this is the backstop for a file written
 * straight to disk. It matches the per-file bootstrap cap so one instruction
 * file can never dominate the injected-context budget.
 */
export const INSTRUCTION_RENDER_MAX_CHARS = 20_000;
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

function truncateForPrompt(fileName: string, content: string): {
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

async function readScope(filePath: string, fileName: string): Promise<string | null> {
  // Stat-validated cache: an edit is visible on the very next turn.
  const raw = await readFileCached(filePath);
  const trimmed = raw?.trim();
  if (!trimmed || !hasMeaningfulInstructionContent(fileName, trimmed)) return null;
  return trimmed;
}

function renderScope(
  scope: InstructionScopeRender,
  content: string | null,
): { block: string; render: InstructionScopeRender } {
  const lines = [`## ${scope.heading}`, "", scope.scopeNote];
  if (content) {
    const { content: rendered, truncated } = truncateForPrompt(scope.fileName, content);
    lines.push(`File: \`${scope.filePath}\``, "", rendered);
    return { block: lines.join("\n"), render: { ...scope, present: true, truncated } };
  }
  lines.push(
    `File: \`${scope.filePath}\` — not created yet. Create it only for a standing rule this whole scope needs on every turn.`,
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
  const blocks: string[] = [];
  const scopes: InstructionScopeRender[] = [];

  const push = (scope: InstructionScopeRender, content: string | null) => {
    const { block, render } = renderScope(scope, content);
    blocks.push(block);
    scopes.push(render);
  };

  try {
    const sitePath = resolveAllAgentsFilePath();
    push(
      {
        fileName: ALL_AGENTS_FILENAME,
        heading: `${ALL_AGENTS_FILENAME} — Site-wide instructions`,
        scopeNote: "Applies to every agent on this Easy site.",
        filePath: sitePath,
        present: false,
        truncated: false,
      },
      await readScope(sitePath, ALL_AGENTS_FILENAME),
    );
  } catch (err) {
    console.warn(`[instructions] site scope unavailable: ${(err as Error).message}`);
  }

  if (params.sessionKey) {
    try {
      const projectId = getSessionProjectId(params.sessionKey);
      const projectPath = resolveProjectAgentsFilePath(projectId);
      const projectName = getProject(projectId)?.name ?? projectId;
      push(
        {
          fileName: PROJECT_AGENTS_FILENAME,
          heading: `${PROJECT_AGENTS_FILENAME} — Project instructions`,
          scopeNote: `Applies to every agent and chat in the project "${projectName}".`,
          filePath: projectPath,
          present: false,
          truncated: false,
        },
        await readScope(projectPath, PROJECT_AGENTS_FILENAME),
      );
    } catch (err) {
      // Fail closed to site-only rather than leaking another Project's file.
      console.warn(`[instructions] project scope unavailable: ${(err as Error).message}`);
    }
  }

  if (params.includeAgentScope && params.workspaceDir) {
    const agentPath = nodePath.join(params.workspaceDir, AGENT_INSTRUCTIONS_FILENAME);
    push(
      {
        fileName: AGENT_INSTRUCTIONS_FILENAME,
        heading: `${AGENT_INSTRUCTIONS_FILENAME} — Agent instructions`,
        scopeNote: "Applies to you alone.",
        filePath: agentPath,
        present: false,
        truncated: false,
      },
      await readScope(agentPath, AGENT_INSTRUCTIONS_FILENAME),
    );
  }

  return { text: blocks.join("\n\n"), scopes };
}
