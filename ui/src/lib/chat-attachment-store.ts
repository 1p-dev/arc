import type { GatewayClient } from "@/gateway/client";
import mime from "mime";

const MANIFEST_START = "<chat-attachments>";
const MANIFEST_END = "</chat-attachments>";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;

const agentWorkspaceIdCache = new Map<string, string>();

export interface ChatAttachmentRef {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
}

function normaliseMimeType(mimeType: string | undefined, fileName: string): string {
  if (mimeType && mimeType.trim()) return mimeType.trim().toLowerCase();
  return mime.getType(fileName) ?? "application/octet-stream";
}

function sanitiseFileName(fileName: string): string {
  const trimmed = fileName.trim();
  const cleaned = trimmed
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\.+$/, "")
    .trim();
  return cleaned || "attachment";
}

function splitFileName(fileName: string): { base: string; ext: string } {
  const safe = sanitiseFileName(fileName);
  const dot = safe.lastIndexOf(".");
  if (dot <= 0 || dot === safe.length - 1) {
    return { base: safe, ext: "" };
  }
  return {
    base: safe.slice(0, dot),
    ext: safe.slice(dot),
  };
}

function buildRelativePath(fileName: string, attempt: number, now: Date): string {
  const year = now.getFullYear();
  const month = MONTHS[now.getMonth()] ?? "unk";
  const day = String(now.getDate()).padStart(2, "0");
  const { base, ext } = splitFileName(fileName);
  const candidate = attempt <= 0 ? `${base}${ext}` : `${base} (${attempt + 1})${ext}`;
  return `attachments/${year}/${month}/${day}/${candidate}`;
}

function isWorkspaceExistsError(payload: unknown): boolean {
  const text = JSON.stringify(payload ?? "");
  return text.includes("workspace_file_exists");
}

export async function resolveAgentWorkspaceId(
  gateway: GatewayClient,
  agentId: string,
): Promise<string> {
  const cached = agentWorkspaceIdCache.get(agentId);
  if (cached) return cached;

  const res = await gateway.request("workspace.list");
  if (!res.ok || !Array.isArray(res.payload)) {
    throw new Error(`Failed to list workspaces for agent ${agentId}`);
  }

  const workspaces = res.payload as Array<{ id: string; agentId?: string; kind?: string }>;
  const match = workspaces.find((ws) => ws.agentId === agentId && ws.kind === "agent")
    ?? workspaces.find((ws) => ws.agentId === agentId);
  if (!match) {
    throw new Error(`No registered workspace found for agent ${agentId}`);
  }

  agentWorkspaceIdCache.set(agentId, match.id);
  return match.id;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const commaIdx = dataUrl.indexOf(",");
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export async function uploadChatAttachment(
  gateway: GatewayClient,
  agentId: string,
  attachment: {
    fileName: string;
    mimeType?: string;
    contentBase64: string;
    now?: Date;
  },
): Promise<ChatAttachmentRef> {
  const workspaceId = await resolveAgentWorkspaceId(gateway, agentId);
  const now = attachment.now ?? new Date();
  const mimeType = normaliseMimeType(attachment.mimeType, attachment.fileName);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const path = buildRelativePath(attachment.fileName, attempt, now);
    const res = await gateway.request("workspace.files.upload", {
      workspaceId,
      path,
      contentBase64: attachment.contentBase64,
      overwrite: false,
    });

    if (res.ok) {
      const payload = res.payload as { size?: number } | undefined;
      const storedName = sanitiseFileName(path.split("/").pop() ?? attachment.fileName);
      return {
        workspaceId,
        path,
        fileName: storedName,
        mimeType,
        size: payload?.size ?? Math.ceil((attachment.contentBase64.length * 3) / 4),
      };
    }

    if (isWorkspaceExistsError(res.payload) || isWorkspaceExistsError(res.error)) {
      continue;
    }

    const message = (res.payload as { message?: string } | undefined)?.message
      ?? res.error?.message
      ?? "Failed to upload attachment";
    throw new Error(message);
  }

  throw new Error(`Failed to create a unique attachment path for ${attachment.fileName}`);
}

export async function buildSignedWorkspaceFileUrl(
  gateway: GatewayClient,
  ref: Pick<ChatAttachmentRef, "workspaceId" | "path">,
  options?: {
    download?: boolean;
    fileName?: string;
  },
): Promise<string> {
  const base = gateway.httpBaseUrl;
  if (!base) throw new Error("No HTTP base URL available");

  const u = new URL("/__jobs__/workspace-file", base);
  u.searchParams.set("workspaceId", ref.workspaceId);
  u.searchParams.set("path", ref.path);
  if (options?.download) {
    u.searchParams.set("download", "1");
    if (options.fileName) {
      u.searchParams.set("filename", sanitiseFileName(options.fileName));
    }
  }
  return gateway.signedUrl(u.toString());
}

export function appendAttachmentManifest(
  text: string,
  refs: readonly ChatAttachmentRef[],
): string {
  if (refs.length === 0) return text;
  const manifest = `${MANIFEST_START}${JSON.stringify(refs)}${MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

export function extractAttachmentManifest(text: string): {
  text: string;
  attachments: ChatAttachmentRef[];
} {
  const start = text.indexOf(MANIFEST_START);
  const end = text.indexOf(MANIFEST_END);
  if (start === -1 || end === -1 || end < start) {
    return { text, attachments: [] };
  }

  const before = text.slice(0, start).replace(/\s+$/, "");
  const after = text.slice(end + MANIFEST_END.length).replace(/^\s+/, "");
  const body = text.slice(start + MANIFEST_START.length, end).trim();

  try {
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed)) throw new Error("Attachment manifest is not an array");
    const attachments = parsed
      .map((entry) => entry as Partial<ChatAttachmentRef>)
      .filter((entry) =>
        typeof entry.workspaceId === "string" &&
        typeof entry.path === "string" &&
        typeof entry.fileName === "string" &&
        typeof entry.mimeType === "string" &&
        typeof entry.size === "number",
      )
      .map((entry) => ({
        workspaceId: entry.workspaceId!,
        path: entry.path!,
        fileName: entry.fileName!,
        mimeType: entry.mimeType!,
        size: entry.size!,
      }));

    const stripped = [before, after].filter(Boolean).join("\n\n");
    return { text: stripped, attachments };
  } catch {
    return { text, attachments: [] };
  }
}
