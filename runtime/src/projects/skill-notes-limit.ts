import { Buffer } from "node:buffer";

export const SKILL_NOTES_MAX_BYTES = 4_096;

export type SkillNotesLimitExceeded = {
  currentBytes: number;
  proposedBytes: number;
  limitBytes: number;
};

export type SkillNotesContent = string | Uint8Array;

export type CheckSkillNotesLimitOptions = {
  allowOversizedShrink?: boolean;
};

function contentByteLength(content: SkillNotesContent | null | undefined): number {
  if (content == null) {
    return 0;
  }
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
}

export function checkSkillNotesLimit(
  currentContent: SkillNotesContent | null | undefined,
  proposedContent: SkillNotesContent,
  options: CheckSkillNotesLimitOptions = {},
): SkillNotesLimitExceeded | null {
  const currentBytes = contentByteLength(currentContent);
  const proposedBytes = contentByteLength(proposedContent);
  if (
    proposedBytes <= SKILL_NOTES_MAX_BYTES ||
    (options.allowOversizedShrink === true && proposedBytes < currentBytes)
  ) {
    return null;
  }
  return {
    currentBytes,
    proposedBytes,
    limitBytes: SKILL_NOTES_MAX_BYTES,
  };
}
