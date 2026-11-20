/**
 * Reading `workspace://` links in chat text (#871).
 *
 * The runtime writes these links through one builder
 * (`runtime/src/workspaces/media-reference-grammar.ts`, `workspaceFileUrl`):
 * the workspace id and every path segment percent-encoded, then an optional
 * query such as `?preview=wide`. This module is the chat's reader of them.
 * Links in transcripts written before that builder carry raw paths, and a raw
 * space is not allowed in a Markdown link destination, so the parser drops
 * such a link to plain text; `repairLegacyWorkspaceLinks` encodes those spaces
 * before the text is parsed, so an old link still opens its file.
 */

export const WORKSPACE_LINK_PREFIX = "workspace://";

/** Whether an address is a `workspace://` link, in any case: the one test every reader of such links uses. */
export function isWorkspaceLink(href: string): boolean {
  return href.toLowerCase().startsWith(WORKSPACE_LINK_PREFIX);
}

export interface WorkspaceOpenTarget {
  workspaceId: string;
  path?: string;
  preview?: "standard" | "wide";
}

/** A segment decoded, or left as written when it is not valid percent-encoding
 *  (an old raw name with a bare `%`), so a bad link never throws in render. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The workspace, the file's path (each segment decoded) and the preview mode a link names. */
export function parseWorkspaceHref(href: string): WorkspaceOpenTarget {
  const raw = href.slice(WORKSPACE_LINK_PREFIX.length);
  const queryAt = raw.indexOf("?");
  const pathPart = queryAt === -1 ? raw : raw.slice(0, queryAt);
  const params = new URLSearchParams(queryAt === -1 ? "" : raw.slice(queryAt + 1));
  const previewRaw = params.get("preview");
  const preview = previewRaw === "wide" || previewRaw === "standard" ? previewRaw : undefined;

  const slashIdx = pathPart.indexOf("/");
  if (slashIdx === -1) {
    return { workspaceId: decodeSegment(pathPart), preview };
  }
  return {
    workspaceId: decodeSegment(pathPart.slice(0, slashIdx)),
    path: pathPart
      .slice(slashIdx + 1)
      .split("/")
      .map(decodeSegment)
      .join("/"),
    preview,
  };
}

const LINK_DESTINATION_START = `](${WORKSPACE_LINK_PREFIX}`;
const FENCE = /^\s{0,3}(```|~~~)/;
/** A destination followed by a Markdown link title, which its space belongs to. */
const DESTINATION_WITH_TITLE = /^\S+\s+(?:"[^"]*"|'[^']*')$/;

/**
 * The end of a link destination that starts at `from`: the `)` that balances
 * the link's opening `(`, before the end of the line. -1 when there is none.
 */
function destinationEnd(line: string, from: number): number {
  let depth = 1;
  for (let index = from; index < line.length; index++) {
    const character = line[index];
    if (character === "(") {
      depth++;
    } else if (character === ")") {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function repairLine(line: string): string {
  let out = "";
  let cursor = 0;
  for (;;) {
    const start = line.indexOf(LINK_DESTINATION_START, cursor);
    if (start === -1) {
      break;
    }
    const destinationStart = start + 2;
    const end = destinationEnd(line, destinationStart);
    if (end === -1) {
      break;
    }
    const destination = line.slice(destinationStart, end);
    const repaired =
      destination.includes(" ") && !DESTINATION_WITH_TITLE.test(destination)
        ? destination.replace(/ /g, "%20")
        : destination;
    out += line.slice(cursor, destinationStart) + repaired;
    cursor = end;
  }
  return out + line.slice(cursor);
}

/**
 * Encode the spaces in old, raw `workspace://` link destinations so Markdown
 * keeps them as links. Outside fenced code only, and one line at a time: a
 * destination never spans lines. A destination whose parentheses do not
 * balance on its line is left as it is (it renders as text, as it always did).
 */
export function repairLegacyWorkspaceLinks(markdown: string): string {
  if (!markdown.includes(LINK_DESTINATION_START)) {
    return markdown;
  }
  let inFence = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : repairLine(line);
    })
    .join("\n");
}
