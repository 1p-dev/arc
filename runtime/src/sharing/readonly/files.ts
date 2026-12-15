/**
 * The files a read-only copy offers: the chat's own shared files, with no
 * picking (Frank, 2026-11-16: "the files that the agent has shared should be
 * somehow available to the receiver ... they're sharing so it all shows").
 *
 * The set is what the app shows for the chat: the files open in its tabs
 * (where what the agent makes opens without being asked, and what the
 * operator opened), then the files the agent links in its replies with a
 * `workspace://` link, each once, in that order, at most
 * `READONLY_SHARED_FILES_MAX`. The operator may mark one as not shared
 * (`excluded` on the copy), which the route reads at each request. Each file
 * passes the files share's own admission (`admitShareDocument`: a plain path
 * inside a workspace the chat's agent may read, never a secret-bearing or
 * protected file, never a link or a file with two names) before the copy
 * reads it, and is read again through the attachments' own checks
 * (`readUploadBytes`).
 */

import MarkdownIt from "markdown-it";
import { readPanels } from "../../panels/store.js";
import { messageSpeakerKind } from "../../sessions/message-speaker.js";
import { parseWorkspaceMediaReference } from "../../workspaces/media-reference-grammar.js";
import { admitShareDocument, shareableTabFile } from "../documents.js";
import { READONLY_SHARED_FILES_MAX, type ReadonlyFilePick } from "./types.js";

/** A reader of the agent's Markdown as the page reads it (`render.ts`), to find its links. */
const links = new MarkdownIt({ html: false, linkify: false });
type MarkdownPart = ReturnType<MarkdownIt["parse"]>[number];
links.validateLink = (url: string) => /^workspace:\/\//i.test(url.trim());

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The chat's file tabs, as workspace paths: what its preview panel shows. */
export function panelFilePicks(sessionKey: string, now: number): ReadonlyFilePick[] {
  return readPanels(sessionKey, now).state.tabs.flatMap((tab) => {
    const file = shareableTabFile(tab);
    return file ? [{ workspaceId: file.workspaceId, path: file.path }] : [];
  });
}

/** A `workspace://` link as a workspace and a path, or null for anything the parser refuses. */
export function workspaceLinkPick(link: string): ReadonlyFilePick | null {
  try {
    const parsed = parseWorkspaceMediaReference(link);
    return { workspaceId: parsed.workspaceIdOrSlug, path: parsed.relativePath };
  } catch {
    return null;
  }
}

/** The `workspace://` targets of a reply's Markdown links and images, as the page would draw them: never one in code. */
function workspaceLinksIn(text: string): string[] {
  const found: string[] = [];
  const walk = (parts: readonly MarkdownPart[]) => {
    for (const part of parts) {
      const target =
        part.type === "link_open" ? part.attrGet("href") : part.type === "image" ? part.attrGet("src") : null;
      if (target && /^workspace:\/\//i.test(target)) {
        found.push(target);
      }
      if (part.children) {
        walk(part.children);
      }
    }
  };
  walk(links.parse(text, {}));
  return found;
}

/** The files the agent links in its replies, in the order it linked them. */
export function linkedFilePicks(messages: readonly unknown[]): ReadonlyFilePick[] {
  const picks: ReadonlyFilePick[] = [];
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message || messageSpeakerKind(message) !== "agent" || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      const record = asRecord(block);
      if (record?.type !== "text" || typeof record.text !== "string") {
        continue;
      }
      for (const link of workspaceLinksIn(record.text)) {
        const pick = workspaceLinkPick(link);
        if (pick) {
          picks.push(pick);
        }
      }
    }
  }
  return picks;
}

function key(pick: ReadonlyFilePick): string {
  return `${pick.workspaceId}\u0000${pick.path}`;
}

/** An as-given file reference whose admission canonicalised it to a different workspace id or path. */
export type ReadonlyFileAlias = {
  from: ReadonlyFilePick;
  to: ReadonlyFilePick;
};

/**
 * The picks a snapshot reads, after the files share's admission, alongside any
 * as-given picks whose workspace id or path canonicalised to a different value
 * (so a retake can carry saved exclusions from a slug id onto the canonical id).
 */
export async function admitReadonlyFilesWithAliases(
  picks: readonly ReadonlyFilePick[],
  caller: { agentId: string; sessionKey: string },
  admit: typeof admitShareDocument = admitShareDocument,
): Promise<{ admitted: ReadonlyFilePick[]; aliases: ReadonlyFileAlias[] }> {
  const admitted: ReadonlyFilePick[] = [];
  const aliases: ReadonlyFileAlias[] = [];
  const tried = new Set<string>();
  const kept = new Set<string>();
  for (const pick of picks) {
    if (admitted.length >= READONLY_SHARED_FILES_MAX || tried.has(key(pick))) {
      continue;
    }
    tried.add(key(pick));
    const result = await admit({ workspaceId: pick.workspaceId, path: pick.path, caller }).catch(() => null);
    // The admitted path is the plain one, so two spellings of one file are one file, with one id.
    const plain = result?.ok ? { workspaceId: result.document.workspaceId, path: result.document.path } : null;
    if (!plain) {
      continue;
    }
    const plainKey = key(plain);
    if (!kept.has(plainKey)) {
      kept.add(plainKey);
      admitted.push(plain);
    }
    if (plainKey !== key(pick)) {
      aliases.push({ from: pick, to: plain });
    }
  }
  return { admitted, aliases };
}

/**
 * The picks a snapshot reads, after the files share's admission: only a file
 * the chat's own agent may read, a plain path inside its workspace, never one
 * that can hold secrets, a protected store, a link or a file with two names.
 * A pick that fails is left out without a word in the copy.
 */
export async function admitReadonlyFiles(
  picks: readonly ReadonlyFilePick[],
  caller: { agentId: string; sessionKey: string },
  admit: typeof admitShareDocument = admitShareDocument,
): Promise<ReadonlyFilePick[]> {
  return (await admitReadonlyFilesWithAliases(picks, caller, admit)).admitted;
}
