/**
 * The instruction files' methods: `instructions.get` reads ALL-AGENTS.md
 * (`site`), a project's PROJECT-AGENTS.md (`project`) or HARNESS-AGENTS.md
 * (`harness`); `instructions.set` writes one, for the operator's own client
 * only (Frank, 22 Nov 2026: the operator's page edits stay free). Any other
 * caller, an agent's tool over the loopback or an Arc app's credential, is
 * refused and nothing is written: an agent asks with the `instructions` tool,
 * which puts the whole file on a card for the operator's yes.
 */

import { instructionsEditFileName } from "../../canon/permission-requests-instructions.js";
import { INSTRUCTION_PROMPT_MAX_CHARS } from "../../instructions/prompt-limit.js";
import {
  INSTRUCTION_FILE_MAX_BYTES,
  INSTRUCTION_SCOPES,
  readInstructionFile,
  writeInstructionFile,
  type InstructionFileTarget,
  type InstructionScope,
} from "../../instructions/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

function fail(respond: RespondFn, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function readTarget(params: Record<string, unknown>): InstructionFileTarget {
  const scope = INSTRUCTION_SCOPES.find(
    (name) => name === (typeof params.scope === "string" ? params.scope.trim() : ""),
  );
  if (!scope) {
    throw new Error("invalid_instruction_scope");
  }
  // The site file and the harness practices belong to no project.
  if (scope !== "project") {
    return { scope: scope satisfies InstructionScope };
  }
  const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (!projectId) {
    throw new Error("project_id_required");
  }
  return { scope, projectId };
}

export const agentInstructionsHandlers: GatewayRequestHandlers = {
  "instructions.get": async ({ params, respond }) => {
    try {
      respond(true, await readInstructionFile(readTarget(params)));
    } catch (error) {
      fail(respond, error);
    }
  },

  "instructions.set": async ({ params, respond, client }) => {
    try {
      const target = readTarget(params);
      if (!isOwnerOperatorCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `instruction_edit_needs_operator: ${instructionsEditFileName(target.scope)} is written here only from the operator's own page. Nothing was written. An agent asks with instructions(action=edit), which puts the whole file on a card for the operator's yes.`,
          ),
        );
        return;
      }
      if (typeof params.content !== "string") {
        throw new Error("instruction_content_required");
      }
      const expectedRevision =
        params.expectedRevision === null
          ? null
          : typeof params.expectedRevision === "string"
            ? params.expectedRevision
            : undefined;
      respond(
        true,
        await writeInstructionFile({
          ...target,
          content: params.content,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        }),
      );
    } catch (error) {
      fail(respond, error);
    }
  },

  "instructions.limits": ({ respond }) => {
    respond(true, { maxBytes: INSTRUCTION_FILE_MAX_BYTES, promptMaxChars: INSTRUCTION_PROMPT_MAX_CHARS });
  },
};
