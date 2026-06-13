import type { GatewayClient } from "@/gateway/client";
import type {
  NamedWorkspace,
  WorkspaceListResult,
  WorkspaceDownloadResult,
  WorkspaceUploadResult,
} from "@/gateway/jobsApi";
import { getWorkspaceList, invalidateWorkspaceList } from "@/gateway/workspaceCache";

// Marker stored as the workspace's description so we can find the Notes
// workspace independently of its name (user can technically rename it via the
// workspace browser, though we hide it from the selector).
export const NOTES_WS_NAME = "Notes";
export const NOTES_WS_DESCRIPTION = "__personal_notes__";

const NOTE_FILENAME_RE = /^([0-9a-f-]{36})\.md$/i;

export type NoteMeta = {
  id: string;
  modifiedAt: string;
  size: number;
};

export function isNotesWorkspace(ws: Pick<NamedWorkspace, "description">): boolean {
  return ws.description === NOTES_WS_DESCRIPTION;
}

export async function ensureNotesWorkspace(gw: GatewayClient): Promise<string> {
  const workspaces = await getWorkspaceList(gw).catch(() => [] as NamedWorkspace[]);
  const existing = workspaces.find(isNotesWorkspace);
  if (existing) return existing.id;
  const createRes = await gw.request("workspace.create", {
    name: NOTES_WS_NAME,
    description: NOTES_WS_DESCRIPTION,
    isManual: false,
  });
  if (!createRes.ok) {
    throw new Error(createRes.error?.message ?? "Failed to create Notes workspace");
  }
  invalidateWorkspaceList();
  const ws = createRes.payload as NamedWorkspace;
  return ws.id;
}

export async function listNotes(
  gw: GatewayClient,
  workspaceId: string,
): Promise<NoteMeta[]> {
  const res = await gw.request("workspace.files.list", {
    workspaceId,
    path: "",
    includeHidden: false,
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "Failed to list notes");
  }
  const result = res.payload as WorkspaceListResult;
  const notes: NoteMeta[] = [];
  for (const e of result.entries) {
    if (e.kind !== "file") continue;
    const m = e.name.match(NOTE_FILENAME_RE);
    if (!m) continue;
    notes.push({ id: m[1], modifiedAt: e.modifiedAt, size: e.size ?? 0 });
  }
  return notes;
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export async function readNote(
  gw: GatewayClient,
  workspaceId: string,
  noteId: string,
): Promise<string> {
  const res = await gw.request("workspace.files.download", {
    workspaceId,
    path: `${noteId}.md`,
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "Failed to read note");
  }
  const result = res.payload as WorkspaceDownloadResult;
  return decodeBase64Utf8(result.contentBase64);
}

export async function writeNote(
  gw: GatewayClient,
  workspaceId: string,
  noteId: string,
  markdown: string,
): Promise<{ modifiedAt: string }> {
  const res = await gw.request("workspace.files.upload", {
    workspaceId,
    path: `${noteId}.md`,
    contentBase64: encodeBase64Utf8(markdown),
    overwrite: true,
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "Failed to save note");
  }
  const result = res.payload as WorkspaceUploadResult;
  return { modifiedAt: result.modifiedAt };
}

export async function deleteNote(
  gw: GatewayClient,
  workspaceId: string,
  noteId: string,
): Promise<void> {
  const res = await gw.request("workspace.files.delete", {
    workspaceId,
    path: `${noteId}.md`,
  });
  if (!res.ok) {
    throw new Error(res.error?.message ?? "Failed to delete note");
  }
}

export function newNoteId(): string {
  return crypto.randomUUID();
}

export function parseNoteIdFromPath(path: string): string | null {
  const last = path.split("/").pop() ?? path;
  const m = last.match(NOTE_FILENAME_RE);
  return m ? m[1] : null;
}

// Plate.js emits an "empty" editor as zero-width space + newline.
// JavaScript's trim() doesn't strip ZWSP / similar invisible
// characters, so a vanilla `s.trim() === ""` check would treat freshly
// created empty notes as non-empty. This helper strips the invisible
// joiners we've actually seen Plate emit and then trims regular whitespace.
// Codepoints: U+200B ZWSP, U+200C ZWNJ, U+200D ZWJ, U+2060 word joiner,
// U+FEFF zero-width no-break space (BOM).
// eslint-disable-next-line no-irregular-whitespace, no-misleading-character-class
const INVISIBLE_RE = /[​‌‍⁠﻿]/g;

export function isEffectivelyEmpty(s: string): boolean {
  return s.replace(INVISIBLE_RE, "").trim().length === 0;
}

export function notePreview(markdown: string): { first: string; second: string } {
  const lines = markdown
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").replace(INVISIBLE_RE, "").trim())
    .filter((l) => l.length > 0);
  return { first: lines[0] ?? "", second: lines[1] ?? "" };
}
