import { useCallback, useContext, useId, useRef, useState } from "react";
import { Link, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { GatewayContext } from "@/gateway/store";

/** The chat an import starts: its session key and the first message the agent reads. */
export interface PendingSession { key: string; message: string }

const URL_PATTERN = /^https?:\/\//i;

function importChatKey(agentId: string): string {
  return `agent:${agentId}:aa:${crypto.randomUUID()}`;
}

function urlImportMessage(url: string): string {
  return `Please import the skill at this URL using the skill-marketplace skill.\n\nURL: ${url}\n\nUse skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to fetch, scan, and install the skill. If the skill's frontmatter doesn't include an emoji in metadata.player-one.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;
}

function uploadImportMessage(paths: string[], tmpDir: string): string {
  return `I've uploaded ${paths.length} file(s) to your workspace for skill import.\n\nFiles: ${paths.join(", ")}\nWorkspace path: ${tmpDir}/\n\nPlease import this skill using the skill-marketplace skill. Use skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to scan and install the skill from the workspace path above. If the skill's frontmatter doesn't include an emoji in metadata.player-one.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;
}

/** The files a drop carries, folders walked, with their paths inside it. */
async function droppedFiles(transfer: DataTransfer): Promise<Array<{ path: string; file: File }>> {
  const collected: Array<{ path: string; file: File }> = [];
  const entries = Array.from(transfer.items)
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean) as FileSystemEntry[];
  if (entries.length === 0) {
    for (const file of Array.from(transfer.files)) collected.push({ path: file.name, file });
    return collected;
  }
  const readEntry = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      collected.push({ path: `${prefix}${entry.name}`, file });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      for (const child of children) await readEntry(child, `${prefix}${entry.name}/`);
    }
  };
  for (const entry of entries) await readEntry(entry, "");
  return collected;
}

/**
 * Skills -> Import on the agent page: a form, under the section's one header.
 * A file or folder dropped or chosen is uploaded to a `tmp/skill-import-*`
 * folder in the agent's workspace and a URL is passed as it is; either way a
 * chat with the agent starts, and the agent checks the skill before it
 * installs it.
 */
export function AgentSkillsImport({ agentId, workspaceId, onStartImportChat }: {
  agentId: string;
  workspaceId?: string;
  onStartImportChat?: (pending: PendingSession) => void;
}) {
  const headingId = useId();
  const gw = useContext(GatewayContext);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const trimmedUrl = urlInput.trim();
  const urlValid = Boolean(trimmedUrl) && URL_PATTERN.test(trimmedUrl);

  const handleUrlImport = useCallback((url: string) => {
    if (!onStartImportChat) return;
    onStartImportChat({ key: importChatKey(agentId), message: urlImportMessage(url) });
  }, [agentId, onStartImportChat]);

  /** Uploads the files and starts the chat; false when the upload failed (the toast says why). */
  const uploadAndStart = useCallback(async (collected: Array<{ path: string; file: File }>): Promise<boolean> => {
    if (!onStartImportChat || !workspaceId) return false;
    setUploading(true);
    const tmpDir = `tmp/skill-import-${Date.now()}`;
    try {
      for (const { path, file } of collected) {
        const content = await file.arrayBuffer();
        const base64 = btoa(String.fromCharCode(...new Uint8Array(content)));
        await gw.request("workspace.files.upload", {
          workspaceId,
          path: `${tmpDir}/${path}`,
          contentBase64: base64,
          overwrite: true,
        });
      }
    } catch (err) {
      toast.error(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
      setUploading(false);
      return false;
    }
    setUploading(false);
    onStartImportChat({
      key: importChatKey(agentId),
      message: uploadImportMessage(collected.map((entry) => entry.path), tmpDir),
    });
    return true;
  }, [agentId, workspaceId, gw, onStartImportChat]);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (!onStartImportChat || !workspaceId) return;
    // A dragged link is imported by its address.
    const droppedUrl = (e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain") || "").trim();
    if (droppedUrl && URL_PATTERN.test(droppedUrl)) {
      handleUrlImport(droppedUrl);
      return;
    }
    const collected = await droppedFiles(e.dataTransfer);
    if (collected.length === 0) return;
    await uploadAndStart(collected);
  }, [onStartImportChat, workspaceId, handleUrlImport, uploadAndStart]);

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length || !onStartImportChat || !workspaceId) return;
    const collected = Array.from(files).map((file) => ({ path: file.webkitRelativePath || file.name, file }));
    // Clear the input once the chat starts, so the same file can be chosen again.
    if (await uploadAndStart(collected) && fileInputRef.current) fileInputRef.current.value = "";
  }, [onStartImportChat, workspaceId, uploadAndStart]);

  const submitUrl = () => {
    if (!urlValid) return;
    handleUrlImport(trimmedUrl);
    setUrlInput("");
  };

  return (
    <section aria-labelledby={headingId} data-testid="agent-skills-import" className="max-w-3xl space-y-6">
      <SectionHeader
        headingId={headingId}
        title="Import a skill"
        description="Drop a SKILL.md file or a skill folder, or paste a link to one. The agent opens a chat, checks the skill for security problems and installs it if it passes."
      />

      {onStartImportChat && workspaceId ? (
        <div className="space-y-4">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            data-testid="skill-import-file-input"
            onChange={handleFileSelect}
          />
          <div
            role="button"
            tabIndex={0}
            aria-label="Drop a skill file, folder or link, or choose files"
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
            onClick={() => !uploading && fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && !uploading) {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className={`rounded-xl border-2 border-dashed p-10 text-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              uploading
                ? "border-muted-foreground/40 text-muted-foreground cursor-wait"
                : dragOver
                  ? "border-primary bg-primary/5 text-primary"
                  : "border-muted-foreground/20 text-muted-foreground hover:border-muted-foreground/40"
            }`}
          >
            {uploading ? (
              <>
                <Loader2 className="mx-auto mb-3 h-6 w-6 animate-spin" aria-hidden="true" />
                <p className="text-sm font-medium">Uploading to the agent's workspace…</p>
              </>
            ) : (
              <>
                <Upload className="mx-auto mb-3 h-6 w-6" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">Drop a skill file, folder or link here</p>
                <p className="mt-1 text-xs">or click to choose files</p>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label className="relative flex-1">
              <span className="sr-only">Skill link</span>
              <Link className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <input
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") submitUrl(); }}
                placeholder="Or paste a link to a skill (GitHub, a raw file)"
                className="h-8 w-full rounded-lg border border-input bg-card pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
              />
            </label>
            <Button type="button" size="sm" className="h-8 text-xs" onClick={submitUrl} disabled={!urlValid}>
              Import
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Files are uploaded to the agent's workspace and links are fetched by the agent. Both are checked before anything is installed.
          </p>
        </div>
      ) : (
        <p className="py-8 text-sm text-muted-foreground">
          {!workspaceId ? "This agent has no workspace, and importing needs one." : "Importing is not available for this agent."}
        </p>
      )}

      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-foreground">Before you import</h3>
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
          <li>Skills from other sources are often loosely organised. Paste one into a chat first and the agent can review and tidy it before you import it.</li>
          <li>The check looks for hidden instructions to the agent, attempts to send credentials elsewhere, invisible characters and permissions the skill does not need.</li>
          <li>An imported skill goes into the agent's workspace and is listed under Select, where you choose how the agent loads it.</li>
        </ul>
      </div>
    </section>
  );
}
