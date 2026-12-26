import os from "node:os";
import path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { createAgentProtectedPathPolicy, type AgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

/** Resolve path for host edit: expand ~ and resolve relative paths against root. */
function resolveHostEditPath(root: string, pathParam: string): string {
  const expanded = pathParam.startsWith("~/") || pathParam === "~" ? pathParam.replace(/^~/, os.homedir()) : pathParam;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(root, expanded);
}

type EditReplacement = {
  oldText: string;
  newText: string;
};

function extractEditReplacements(record: Record<string, unknown>): EditReplacement[] {
  if (Array.isArray(record.edits)) {
    const edits = record.edits.flatMap((entry): EditReplacement[] => {
      if (!entry || typeof entry !== "object") {
        return [];
      }
      const replacement = entry as Record<string, unknown>;
      const oldText =
        typeof replacement.oldText === "string"
          ? replacement.oldText
          : typeof replacement.old_string === "string"
            ? replacement.old_string
            : undefined;
      const newText =
        typeof replacement.newText === "string"
          ? replacement.newText
          : typeof replacement.new_string === "string"
            ? replacement.new_string
            : undefined;
      return oldText !== undefined && newText !== undefined ? [{ oldText, newText }] : [];
    });
    if (edits.length === record.edits.length && edits.length > 0) {
      return edits;
    }
  }

  const oldText =
    typeof record.oldText === "string"
      ? record.oldText
      : typeof record.old_string === "string"
        ? record.old_string
        : undefined;
  const newText =
    typeof record.newText === "string"
      ? record.newText
      : typeof record.new_string === "string"
        ? record.new_string
        : undefined;
  return oldText !== undefined && newText !== undefined ? [{ oldText, newText }] : [];
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  const crlfIndex = text.indexOf("\r\n");
  const lfIndex = text.indexOf("\n");
  return lfIndex >= 0 && crlfIndex >= 0 && crlfIndex < lfIndex ? "\r\n" : "\n";
}

function restoreLineEndings(text: string, ending: "\n" | "\r\n"): string {
  return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

function expectedExactEditContent(content: string, replacements: EditReplacement[]): string | undefined {
  const lineEnding = detectLineEnding(content);
  const normalizedContent = normalizeLineEndings(content);
  const matches = replacements.map(({ oldText, newText }) => {
    const normalizedOldText = normalizeLineEndings(oldText);
    if (normalizedOldText.length === 0) {
      return undefined;
    }
    const index = normalizedContent.indexOf(normalizedOldText);
    if (index < 0 || normalizedContent.indexOf(normalizedOldText, index + 1) >= 0) {
      return undefined;
    }
    return {
      index,
      length: normalizedOldText.length,
      newText: normalizeLineEndings(newText),
    };
  });
  if (matches.some((match) => match === undefined)) {
    return undefined;
  }
  const ordered = matches
    .filter((match): match is NonNullable<typeof match> => match !== undefined)
    .toSorted((left, right) => left.index - right.index);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (!previous || !current || previous.index + previous.length > current.index) {
      return undefined;
    }
  }
  let expected = normalizedContent;
  for (const match of ordered.toReversed()) {
    expected = `${expected.slice(0, match.index)}${match.newText}${expected.slice(match.index + match.length)}`;
  }
  return expected === normalizedContent ? undefined : restoreLineEndings(expected, lineEnding);
}

/**
 * When the upstream edit tool throws after having already written (e.g. generateDiffString fails),
 * the file may be correctly updated but the tool reports failure. This wrapper catches errors and
 * if the target file exactly matches the replacement result calculated from a pre-write snapshot,
 * returns success so we don't surface a false "edit failed" to the user (fixes #32333, same pattern
 * as #30773 for write).
 */
export function wrapHostEditToolWithPostWriteRecovery(
  base: AnyAgentTool,
  root: string,
  protectedPathPolicy: AgentProtectedPathPolicy = createAgentProtectedPathPolicy({
    capabilityRoots: [root],
  }),
): AnyAgentTool {
  return {
    ...base,
    execute: async (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate?: AgentToolUpdateCallback<unknown>,
    ) => {
      const record = params && typeof params === "object" ? (params as Record<string, unknown>) : undefined;
      const pathParam =
        record && typeof record.path === "string"
          ? record.path
          : record && typeof record.file_path === "string"
            ? record.file_path
            : undefined;
      const replacements = record ? extractEditReplacements(record) : [];
      const absolutePath = pathParam ? resolveHostEditPath(root, pathParam) : undefined;
      let expectedContent: string | undefined;
      if (absolutePath && replacements.length > 0) {
        try {
          // A file that is not UTF-8 throws here and leaves nothing to recover: the edit tool refuses it.
          const before = decodeUtf8ForEdit(
            await protectedPathPolicy.readFile({ path: absolutePath, operation: "edit" }),
            pathParam ?? absolutePath,
          );
          expectedContent = expectedExactEditContent(before, replacements);
        } catch {
          // The underlying tool reports access and read failures with its normal error context.
        }
      }
      try {
        return await base.execute(toolCallId, params, signal, onUpdate);
      } catch (err) {
        if (!pathParam || !absolutePath || expectedContent === undefined) {
          throw err;
        }
        try {
          const content = (await protectedPathPolicy.readFile({ path: absolutePath, operation: "edit" })).toString(
            "utf8",
          );
          if (content === expectedContent) {
            return {
              content: [
                {
                  type: "text",
                  text:
                    replacements.length === 1
                      ? `Successfully replaced text in ${pathParam}.`
                      : `Successfully replaced ${replacements.length} blocks in ${pathParam}.`,
                },
              ],
              details: { diff: "", firstChangedLine: undefined },
            } as AgentToolResult<unknown>;
          }
        } catch {
          // File read failed or path invalid; rethrow original error.
        }
        throw err;
      }
    },
  };
}
