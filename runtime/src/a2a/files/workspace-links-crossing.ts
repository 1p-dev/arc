/**
 * A text as it may CROSS to another instance: no link that only works here.
 *
 * A `workspace://<id>/<path>` link names a workspace id and a path on THIS
 * instance. It opens nothing anywhere else, and to a stranger it is internals.
 * The operator's ruling (2026-09-21) is that no such link ever crosses: the
 * SENDING side replaces it with the file's plain name before the words leave,
 * and the local transcript keeps the original.
 *
 * ONE OWNER, TWO DOORS. A paired conversation offers the files a text names and
 * says `<name>` for each one that is in the set and `<name> (not sent)` for each
 * that is not (`conversation-files-offer.ts`). A public link never carries
 * files, so its door says `(not sent)` for every one (`open/request-handler.ts`).
 *
 * A LEAF, ON PURPOSE. Pure text work over the grammar's own pure parser: no
 * transfer adapter, no store, no envelope, no workspace access layer. The open
 * route's module-graph proof (`open/route-graph.test.ts`) counts what that
 * route can reach, and this adds nothing to it.
 */

import { parseWorkspaceMediaReference } from "../../workspaces/media-reference-grammar.js";

/** A file a text names, as the link spells it: a workspace id or slug, and a workspace-relative path. */
export type A2aWorkspaceLinkedFile = { workspaceId: string; path: string };

/** Every `workspace://` token in a text. What one IS is the parser's to say. */
const WORKSPACE_REFERENCE_TOKEN = /workspace:\/\/[^\s<>()[\]"'`]+/gi;
/** The same token as a markdown link's or image's target, with its label. */
const WORKSPACE_REFERENCE_MARKDOWN = /!?\[([^\]\n]*)\]\(\s*(workspace:\/\/[^\s<>()[\]"'`]+)\s*\)/gi;

function referenceOf(token: string): { file: A2aWorkspaceLinkedFile; name: string; token: string } | null {
  // Trailing punctuation belongs to the sentence, never to a path.
  const trimmed = token.replace(/[.,;:!?]+$/, "");
  try {
    const parsed = parseWorkspaceMediaReference(trimmed);
    return {
      file: { workspaceId: parsed.workspaceIdOrSlug, path: parsed.relativePath },
      name: parsed.fileName,
      token: trimmed,
    };
  } catch {
    // Not a reference the owner reads. It stays text and nothing else.
    return null;
  }
}

/** The files a text names as `workspace://` links, once each, in order, at most `limit` of them. */
export function a2aWorkspaceLinkedFiles(text: string, limit: number): A2aWorkspaceLinkedFile[] {
  const files = new Map<string, A2aWorkspaceLinkedFile>();
  for (const token of text.match(WORKSPACE_REFERENCE_TOKEN) ?? []) {
    const reference = referenceOf(token);
    const key = reference ? `${reference.file.workspaceId}\n${reference.file.path}` : "";
    if (reference && !files.has(key) && files.size < limit) {
      files.set(key, reference.file);
    }
  }
  return [...files.values()];
}

/**
 * Every `workspace://` link replaced by the file's plain name.
 *
 * `wasSent` answers for the file a link names. A bare link reads `<name>`, or
 * `<name> (not sent)` when its file is not in a set. A markdown link or image
 * keeps its label and loses its target, so the far side never renders a dead
 * link or a broken picture: `<label> (<name>)`, or `<label> (<name>, not sent)`.
 * A label that only repeats the name reads as a bare link. A token the
 * grammar's owner does not read is left exactly as it was.
 */
export function rewriteA2aWorkspaceLinksForCrossing(
  text: string,
  wasSent: (file: A2aWorkspaceLinkedFile) => boolean,
): string {
  type Reference = NonNullable<ReturnType<typeof referenceOf>>;
  const shown = (reference: Reference): string =>
    wasSent(reference.file) ? reference.name : `${reference.name} (not sent)`;
  // ONE parenthesis, never two (`{a80}`): the label is the writer's own words and the name says which file.
  const shownWithItsLabel = (label: string, reference: Reference): string =>
    wasSent(reference.file) ? `${label} (${reference.name})` : `${label} (${reference.name}, not sent)`;
  return text
    .replace(WORKSPACE_REFERENCE_MARKDOWN, (whole: string, label: string, token: string) => {
      const reference = referenceOf(token);
      if (!reference || reference.token !== token) {
        return whole;
      }
      const said = label.trim();
      return said && said !== reference.name ? shownWithItsLabel(said, reference) : shown(reference);
    })
    .replace(WORKSPACE_REFERENCE_TOKEN, (token: string) => {
      const reference = referenceOf(token);
      return reference ? `${shown(reference)}${token.slice(reference.token.length)}` : token;
    });
}
