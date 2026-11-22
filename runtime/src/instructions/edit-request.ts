/**
 * The gateway's half of an `instructions-edit` card
 * (`canon/permission-requests-instructions.ts`): read the file again before the
 * card goes up, so it never asks for an edit that is stale already, and write
 * exactly the card's text at Allow, through the instruction store, only while
 * the file is still the revision the card replaces. A file that changed in
 * between writes nothing: the store's own revision check refuses it, and the
 * card shows why and stays open for the operator's No.
 */

import type { InstructionsEditRequestChange } from "../canon/permission-requests-instructions.js";
import { instructionsEditFileName } from "../canon/permission-requests-instructions.js";
import { getProject } from "../projects/store.js";
import { instructionFileSaveRefusal } from "./prompt-limit.js";
import { readInstructionFile, writeInstructionFile, type InstructionFileTarget } from "./store.js";

function targetOf(change: InstructionsEditRequestChange): InstructionFileTarget {
  return change.scope === "project" ? { scope: "project", projectId: change.projectId } : { scope: change.scope };
}

/** The project's name as the runtime holds it, or why there is none. */
function projectName(projectId: string | undefined): { ok: true; name: string } | { ok: false; reason: string } {
  const project = projectId ? getProject(projectId) : null;
  return project ? { ok: true, name: project.name } : { ok: false, reason: `there is no project "${projectId}"` };
}

/** Why the card cannot be raised as asked, or null. */
export async function checkInstructionsEditChange(change: InstructionsEditRequestChange): Promise<string | null> {
  const file = instructionsEditFileName(change.scope);
  if (change.scope === "project") {
    const project = projectName(change.projectId);
    if (!project.ok) {
      return project.reason;
    }
    if (project.name !== change.projectName) {
      return `the project ${change.projectId} is called ${project.name}, not ${change.projectName}`;
    }
  }
  const tooLarge = instructionFileSaveRefusal(file, change.content);
  if (tooLarge) {
    return tooLarge;
  }
  const current = await readInstructionFile(targetOf(change));
  if (current.revision !== change.expectedRevision) {
    return `${file} changed since you read it: read it again with instructions(action=read) and ask with the whole file as it is now`;
  }
  if (current.content.replace(/\n+$/u, "") === change.content.replace(/\n+$/u, "")) {
    return `${file} already holds exactly this text, so there is nothing to ask`;
  }
  return null;
}

/** Write the card's text, or throw with the words the card shows when nothing was written. */
export async function applyInstructionsEditRequest(change: InstructionsEditRequestChange): Promise<void> {
  const file = instructionsEditFileName(change.scope);
  try {
    await writeInstructionFile({
      ...targetOf(change),
      content: change.content,
      expectedRevision: change.expectedRevision,
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error);
    if (code === "instruction_file_revision_conflict") {
      throw new Error(
        `Nothing was written: ${file} changed since this was asked. Answer No; the agent can ask again with the file as it is now.`,
        {
          cause: error,
        },
      );
    }
    throw new Error(`Nothing was written to ${file}: ${code}.`, { cause: error });
  }
}
