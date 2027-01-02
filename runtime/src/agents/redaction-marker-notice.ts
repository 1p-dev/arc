import type { AnyAgentTool } from "./pi-tools.types.js";

/**
 * A warning on the result of `write` and `edit` when the new text brings in a mask that wasn't there before.
 *
 * Command output shows `[REDACTED:key]` in place of a value (`infra/exec-output-redaction.ts`). Text copied from it
 * into a file puts the mask where the real text belongs. The write still goes through: documentation and the redaction
 * code write such markers on purpose.
 */

/** A mask as the redactor writes it, with a name in it. `[REDACTED:...]` in prose is not one. */
const MARKER_RE = /\[REDACTED:[A-Za-z_][A-Za-z0-9_.-]{0,127}\]/gu;
const MAX_NAMED = 3;
const SHELL_REDIRECT_RE = /(?<![<&>])(?:\d+|&)?>>?\|?(?![&>|])(?![ \t]*\/dev\/null(?:\s|$|[;&|)]))/;
const SHELL_WRITE_CMD_RE =
  /(?:^|[;&|(\n])[ \t]*(?:sudo[ \t]+)?(?:(?:tee|sponge|set-content|add-content|out-file)\b|sed\b[^;&|\n]*\s-(?:[A-Za-z]*i|--in-place)\b|perl\b[^;&|\n]*\s-[A-Za-z]*i|awk\b[^;&|\n]*\s-i\s+inplace\b|dd\b[^;&|\n]*\bof=)/im;
const SCRIPT_WRITE_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|write_text|write_bytes|writelines|File\.write|os\.WriteFile)\s*\(|\bopen\s*\([^)\n]*['"](?:[wax]|r\+|w\+|a\+)[bt]?['"]/;

function countMarkers(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) {
    for (const [marker] of text.matchAll(MARKER_RE)) {
      counts.set(marker, (counts.get(marker) ?? 0) + 1);
    }
  }
  return counts;
}

/** The markers `after` holds more often than `before` does. */
export function addedRedactionMarkers(before: readonly string[], after: readonly string[]): string[] {
  const had = countMarkers(before);
  return [...countMarkers(after)].filter(([marker, count]) => count > (had.get(marker) ?? 0)).map(([marker]) => marker);
}

export function redactionMarkerWarning(markers: readonly string[]): string {
  const more = markers.length - MAX_NAMED;
  const named = `${markers.slice(0, MAX_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return (
    `Warning: the text you wrote brings in ${named}, which wasn't there before. That is a mask from command output, ` +
    "not the real text. The file was saved with it. Unless you meant to write the marker itself, look up the real " +
    "text in the source and correct the file."
  );
}

/** Blank out quoted strings and heredoc bodies so redirection/write checks read shell syntax only. */
function unquotedShellSyntax(command: string): string {
  const noQuotes = command.replace(
    /((?<!<)<<(?!<)-?[ \t]*\\?)['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?|'[^']*'|"([^"\\]|\\.)*"/g,
    (_m, op: string | undefined, delim: string | undefined) => (op && delim ? `${op}${delim}` : " "),
  );
  const kept: string[] = [];
  const heredocs: string[] = [];
  for (const line of noQuotes.split("\n")) {
    if (heredocs.length > 0) {
      if (line.replace(/\r$/, "").replace(/^\t+/, "") === heredocs[0]) {
        heredocs.shift();
      }
      continue;
    }
    kept.push(line);
    for (const [, delim] of line.matchAll(/(?<!<)<<(?!<)-?[ \t]*\\?([A-Za-z_][A-Za-z0-9_-]*)/g)) {
      heredocs.push(delim);
    }
  }
  return kept.join("\n");
}

/** One-line warning when an `exec` command writes a redaction marker somewhere (not a search or read). */
export function execRedactionMarkerNotice(command: string): string | undefined {
  const markers = addedRedactionMarkers([], [command]);
  if (markers.length === 0) {
    return undefined;
  }
  const shell = unquotedShellSyntax(command);
  if (!SHELL_REDIRECT_RE.test(shell) && !SHELL_WRITE_CMD_RE.test(shell) && !SCRIPT_WRITE_RE.test(command)) {
    return undefined;
  }
  const more = markers.length - MAX_NAMED;
  const named = `${markers.slice(0, MAX_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return (
    `Warning: this command includes ${named}, which is a placeholder for masked output, not the real text. ` +
    "Unless you meant to write the marker itself, look up the real text in the source and correct what was written."
  );
}

function editTexts(edits: unknown, field: "oldText" | "newText"): string[] {
  return Array.isArray(edits)
    ? edits.flatMap((edit: unknown) => {
        const text = edit && typeof edit === "object" ? (edit as Record<string, unknown>)[field] : undefined;
        return typeof text === "string" ? [text] : [];
      })
    : [];
}

/**
 * Wraps `write` or `edit` inside the parameter normalization, so it sees `content` or `edits`. An edit is compared with
 * the text it replaces. A write is compared with the file as it was, read only when the new text holds a marker;
 * `readBefore` failing means there is no earlier text to compare with.
 */
export function withRedactionMarkerWarning(
  tool: AnyAgentTool,
  readBefore: (args: unknown) => Promise<string>,
): AnyAgentTool {
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
      let added: string[];
      if (typeof record.content === "string") {
        added = addedRedactionMarkers([], [record.content]);
        if (added.length > 0) {
          added = addedRedactionMarkers([await readBefore(args).catch(() => "")], [record.content]);
        }
      } else {
        added = addedRedactionMarkers(editTexts(record.edits, "oldText"), editTexts(record.edits, "newText"));
      }
      const result = await tool.execute(toolCallId, args, signal, onUpdate);
      if (added.length === 0 || !Array.isArray(result.content)) {
        return result;
      }
      return { ...result, content: [...result.content, { type: "text", text: redactionMarkerWarning(added) }] };
    },
  };
}
