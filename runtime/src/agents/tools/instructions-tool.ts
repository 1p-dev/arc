/**
 * The `instructions` tool: an agent's way to the shared instruction files,
 * `ALL-AGENTS.md` (every agent on the site), `HARNESS-AGENTS.md` (every harness
 * agent) and a project's `PROJECT-AGENTS.md` (every agent and chat in it).
 * `read` gives a file's text and its revision; `edit` carries the whole new
 * file and writes nothing itself: it raises an `instructions-edit` card in the
 * operator's chat, and the gateway writes exactly that text on Allow, only
 * while the file is still the revision read (Frank, 22 Nov 2026: an agent's
 * edit of these files needs the operator's yes; the operator's own page edits
 * stay free). The file tools refuse the three files, and say to use this.
 *
 * Every UI function has an agent equivalent: this is the agent's side of the
 * All agents page and Manage Project: Instructions, with the operator's card as
 * the named boundary on writing. Deferred: loaded on demand.
 */

import { INSTRUCTIONS_EDIT_SCOPES } from "../../canon/permission-requests-instructions.js";
import { isFileNotUtf8Error } from "../../infra/utf8-text-edit.js";
import { INSTRUCTION_PROMPT_MAX_CHARS } from "../../instructions/prompt-limit.js";
import {
  assertInstructionFileEditable,
  readInstructionFile,
  type InstructionFileTarget,
} from "../../instructions/store.js";
import {
  getProject,
  getSessionProjectId,
  listProjectsForEntity,
  resolveProjectIdByIdOrName,
} from "../../projects/store.js";
import { agentHasLocalResourcePrincipal } from "../policy/local-resource-principal.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

export const INSTRUCTIONS_TOOL_NAME = "instructions";

const ACTIONS = ["read", "edit"] as const;
type Action = (typeof ACTIONS)[number];

export type InstructionsToolContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

type Resolved = { target: InstructionFileTarget; projectName?: string };

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** The file a call names: the scope, and for a project the chat's own unless it names another it is in. */
function resolveFile(
  agentId: string,
  sessionKey: string | undefined,
  params: Record<string, unknown>,
): { ok: true; file: Resolved } | { ok: false; code: string; message: string } {
  const scope = INSTRUCTIONS_EDIT_SCOPES.find((name) => name === params.file);
  if (!scope) {
    return {
      ok: false,
      code: "invalid_params",
      message: "file is site (ALL-AGENTS.md), harness (HARNESS-AGENTS.md) or project (PROJECT-AGENTS.md).",
    };
  }
  if (scope !== "project") {
    return { ok: true, file: { target: { scope } } };
  }
  const own = sessionKey ? getSessionProjectId(sessionKey) : undefined;
  const asked = typeof params.projectId === "string" ? params.projectId.trim() : "";
  let projectId: string | undefined = own;
  if (asked) {
    try {
      projectId = resolveProjectIdByIdOrName(asked);
    } catch {
      return { ok: false, code: "not_found", message: `There is no project "${asked}". Nothing was read or asked.` };
    }
  }
  if (!projectId) {
    return { ok: false, code: "invalid_params", message: "file=project needs projectId outside a chat." };
  }
  if (projectId !== own && !listProjectsForEntity("agent", agentId).some((project) => project.id === projectId)) {
    return {
      ok: false,
      code: "not_a_member",
      message: "That project is neither this chat's nor one you are in. Nothing was read or asked.",
    };
  }
  const project = getProject(projectId);
  if (!project) {
    return { ok: false, code: "not_found", message: `There is no project "${projectId}". Nothing was read or asked.` };
  }
  return { ok: true, file: { target: { scope: "project", projectId }, projectName: project.name } };
}

async function read(file: Resolved) {
  const current = await readInstructionFile(file.target);
  return ok({
    file: current.fileName,
    ...(file.projectName ? { projectId: current.projectId, projectName: file.projectName } : {}),
    path: current.filePath,
    exists: current.exists,
    revision: current.revision,
    content: current.content,
    maxChars: INSTRUCTION_PROMPT_MAX_CHARS,
    ...(current.promptWarning ? { promptWarning: current.promptWarning } : {}),
  });
}

async function edit(ctx: InstructionsToolContext, agentId: string, file: Resolved, params: Record<string, unknown>) {
  if (typeof params.content !== "string") {
    return err("invalid_params", "content is the whole new file. Nothing was asked.");
  }
  const current = await readInstructionFile(file.target);
  const revision = typeof params.revision === "string" ? params.revision.trim() : undefined;
  if (current.exists && revision === undefined) {
    return err(
      "revision_required",
      `${current.fileName} exists: read it with action=read, and pass its revision with the whole new file. Nothing was asked.`,
    );
  }
  // Before the operator is asked: a card for an edit that would be refused on Allow helps nobody.
  await assertInstructionFileEditable(file.target);
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  const asking = await askForAccess({
    requesterId: agentId,
    change: {
      kind: "instructions-edit",
      scope: file.target.scope,
      ...(file.target.scope === "project" ? { projectId: file.target.projectId, projectName: file.projectName } : {}),
      content: params.content,
      expectedRevision: revision ?? null,
    },
    reason,
    sessionKey,
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey, agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return ok({
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
    note: `${asking.message} The card shows the whole new ${current.fileName}; nothing is written until the operator approves, and nothing if the file changes before then.`,
  });
}

export function createInstructionsTool(ctx: InstructionsToolContext = {}) {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  return {
    name: INSTRUCTIONS_TOOL_NAME,
    label: "Instructions",
    description:
      "The shared instruction files every agent in a scope loads: file=site is ALL-AGENTS.md (every agent on this site), file=harness is HARNESS-AGENTS.md (every harness agent), file=project is PROJECT-AGENTS.md (every agent and chat in this chat's project, or projectId: another project you are in). " +
      "action=read gives the text and its revision. action=edit (content: the whole new file, revision: from read, left out only for a file that does not exist yet; reason: one sentence) writes nothing itself: the operator sees the whole file on a card in this chat and approves or says no, and nothing is written if the file changes first. An empty content empties the file. " +
      "Your own AGENTS.md is not one of these: edit it with the file tools. Change a shared file only for a standing rule the operator asked for, and keep it short: every character costs every agent in scope on every turn.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "read or edit. Defaults to read." },
        file: { type: "string", enum: [...INSTRUCTIONS_EDIT_SCOPES], description: "site, harness or project." },
        projectId: {
          type: "string",
          description: "file=project: a project's id or exact name. Left out: this chat's project.",
        },
        content: { type: "string", description: "edit: the whole new file, never a fragment." },
        revision: { type: "string", description: "edit: the revision action=read gave." },
        reason: { type: "string", description: "edit: why, in one sentence the operator reads on the card." },
      },
      required: ["file"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      if (!agentId) {
        return err("caller_identity_required", "A caller agent identity is required.");
      }
      if (!agentHasLocalResourcePrincipal(agentId)) {
        return err("sandboxed_agent", "A sandboxed agent's instructions are its own AGENTS.md alone.");
      }
      const action = (typeof params.action === "string" ? params.action : "read") as Action;
      if (!ACTIONS.includes(action)) {
        return err("invalid_action", `action is one of ${ACTIONS.join(", ")}.`);
      }
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
      const resolved = resolveFile(agentId, sessionKey, params);
      if (!resolved.ok) {
        return err(resolved.code, resolved.message);
      }
      try {
        return action === "read" ? await read(resolved.file) : await edit(ctx, agentId, resolved.file, params);
      } catch (error) {
        return err(
          isFileNotUtf8Error(error) ? "file_not_utf8" : "instructions_failed",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
