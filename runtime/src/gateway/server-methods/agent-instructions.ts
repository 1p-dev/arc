import { INSTRUCTION_PROMPT_MAX_CHARS } from "../../instructions/prompt-limit.js";
import {
  INSTRUCTION_FILE_MAX_BYTES,
  readInstructionFile,
  writeInstructionFile,
  type InstructionFileTarget,
  type InstructionScope,
} from "../../instructions/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

function fail(respond: RespondFn, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function readTarget(params: Record<string, unknown>): InstructionFileTarget {
  const scope = typeof params.scope === "string" ? params.scope.trim() : "";
  if (scope !== "site" && scope !== "project" && scope !== "harness") {
    throw new Error("invalid_instruction_scope");
  }
  // The site file and the harness practices belong to no project.
  if (scope === "site" || scope === "harness") {
    return { scope: scope as InstructionScope };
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

  "instructions.set": async ({ params, respond }) => {
    try {
      const target = readTarget(params);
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
