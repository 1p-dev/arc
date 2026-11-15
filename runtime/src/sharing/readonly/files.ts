/**
 * "Include files": the chat's files a read-only copy offers for preview, and
 * which of them the dialog offers to pick from (Frank, 2026-11-15: "and allow
 * for filepreview also").
 *
 * The candidates are the chat's own: the files open in its tabs (what its
 * preview panel shows, and the default), the operator's attachments, and the
 * files the agent wrote with its file tools. Each picked file passes the files
 * share's own admission (`admitShareDocument`: a plain path inside a workspace
 * the chat's agent may read, never a secret-bearing or protected file, never a
 * link or a file with two names) before the copy reads it, and is read again
 * through the attachments' own checks (`readUploadBytes`).
 */

import path from "node:path";
import { relativeWithin } from "../../canon/paths.js";
import { readPanels } from "../../panels/store.js";
import { extractAttachmentManifestFromText } from "../../sessions/chat-attachment-manifest-codec.js";
import { messageSpeakerKind } from "../../sessions/message-speaker.js";
import { workspaceGet } from "../../workspaces/manager.js";
import { resolveShareAgent } from "../agent.js";
import { admitShareDocument, shareableTabFile } from "../documents.js";
import { READONLY_SHARED_FILES_MAX, type ReadonlyFilePick } from "./types.js";

export type ReadonlyFileSource = "tab" | "attachment" | "agent";

export type ReadonlyFileCandidate = ReadonlyFilePick & {
  name: string;
  source: ReadonlyFileSource;
  /** Open in the chat's preview panel now: picked when the operator picks nothing. */
  inPanel: boolean;
};

const WRITE_TOOL = /(^|_)(write|edit)(_file)?$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function baseName(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).at(-1) ?? filePath;
}

/** The chat's file tabs, as workspace paths: what its preview panel shows. */
export function panelFilePicks(sessionKey: string, now: number): ReadonlyFilePick[] {
  return readPanels(sessionKey, now).state.tabs.flatMap((tab) => {
    const file = shareableTabFile(tab);
    return file ? [{ workspaceId: file.workspaceId, path: file.path }] : [];
  });
}

/** The operator's attachments in the chat's messages, as workspace paths. */
export function attachmentPicks(messages: readonly unknown[]): ReadonlyFilePick[] {
  const picks: ReadonlyFilePick[] = [];
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message) {
      continue;
    }
    const kind = messageSpeakerKind(message);
    if (kind !== "operator" && kind !== "owner") {
      continue;
    }
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const text = (Array.isArray(blocks) ? blocks : [])
      .map((block) => {
        const record = asRecord(block);
        return record?.type === "text" && typeof record.text === "string" ? record.text : "";
      })
      .join("\n");
    for (const ref of extractAttachmentManifestFromText(text).attachments) {
      picks.push({ workspaceId: ref.workspaceId, path: ref.path });
    }
  }
  return picks;
}

/**
 * The files the agent wrote with its file tools, as named in its tool calls:
 * by workspace and path when the call named a workspace, else under the
 * agent's own workspace (a relative path, or an absolute one inside it).
 */
export function agentWrittenPicks(
  messages: readonly unknown[],
  agentWorkspace: { id: string; root: string } | null,
): ReadonlyFilePick[] {
  const picks: ReadonlyFilePick[] = [];
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      const call = asRecord(block);
      if (!call || (call.type !== "toolCall" && call.type !== "tool_use") || typeof call.name !== "string") {
        continue;
      }
      if (!WRITE_TOOL.test(call.name)) {
        continue;
      }
      const args = asRecord(call.arguments ?? call.input) ?? {};
      const target =
        typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
      if (!target) {
        continue;
      }
      if (typeof args.workspaceId === "string" && args.workspaceId) {
        picks.push({ workspaceId: args.workspaceId, path: target });
        continue;
      }
      if (!agentWorkspace) {
        continue;
      }
      if (!path.isAbsolute(target)) {
        picks.push({ workspaceId: agentWorkspace.id, path: target });
        continue;
      }
      const inside = relativeWithin(agentWorkspace.root, target, { realpath: false });
      if (inside) {
        picks.push({ workspaceId: agentWorkspace.id, path: inside });
      }
    }
  }
  return picks;
}

function key(pick: ReadonlyFilePick): string {
  return `${pick.workspaceId}\u0000${pick.path}`;
}

/** The agent's own workspace, by id and root, or null (a sandboxed or imported agent has none to offer). */
export async function agentWorkspaceOf(agentId: string): Promise<{ id: string; root: string } | null> {
  const agent = resolveShareAgent(agentId);
  if (!agent.ok) {
    return null;
  }
  const workspace = await workspaceGet(agent.workspaceId).catch(() => null);
  return workspace?.localPath ? { id: agent.workspaceId, root: workspace.localPath } : null;
}

/** Every file the dialog offers to pick, each once, the panel's first. */
export function readonlyFileCandidates(params: {
  panel: readonly ReadonlyFilePick[];
  attachments: readonly ReadonlyFilePick[];
  written: readonly ReadonlyFilePick[];
}): ReadonlyFileCandidate[] {
  const seen = new Map<string, ReadonlyFileCandidate>();
  const add = (pick: ReadonlyFilePick, source: ReadonlyFileSource, inPanel: boolean) => {
    const held = seen.get(key(pick));
    if (held) {
      held.inPanel ||= inPanel;
      return;
    }
    seen.set(key(pick), { ...pick, name: baseName(pick.path), source, inPanel });
  };
  for (const pick of params.panel) {
    add(pick, "tab", true);
  }
  for (const pick of params.attachments) {
    add(pick, "attachment", false);
  }
  for (const pick of params.written) {
    add(pick, "agent", false);
  }
  return [...seen.values()].slice(0, READONLY_SHARED_FILES_MAX * 4);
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
  const admitted: ReadonlyFilePick[] = [];
  const seen = new Set<string>();
  for (const pick of picks) {
    if (admitted.length >= READONLY_SHARED_FILES_MAX || seen.has(key(pick))) {
      continue;
    }
    seen.add(key(pick));
    const result = await admit({ workspaceId: pick.workspaceId, path: pick.path, caller }).catch(() => null);
    if (result?.ok) {
      admitted.push({ workspaceId: pick.workspaceId, path: pick.path });
    }
  }
  return admitted;
}
