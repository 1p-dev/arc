import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { DEFAULT_ROLE_FILENAME, loadWorkspaceBootstrapFiles } from "../agents/workspace.js";
import { loadConfig } from "../config/config.js";
import type { MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import type { EngramTargetBinding } from "./types.js";

export type EngramContextFile = {
  name: "ROLE.md" | "READ.md" | "WRITE.md" | "NOTES.md";
  heading: string;
  content: string;
  toolPath: "READ.md" | "WRITE.md" | "NOTES.md" | null;
};

export type EngramContextFileMetadata = Pick<EngramContextFile, "name" | "content">;

export type EngramOwnerRoleLoader = (agentId: string) => Promise<string | null>;

export async function loadEngramOwnerRole(agentId: string): Promise<string | null> {
  const workspaceDir = resolveAgentWorkspaceDir(loadConfig(), agentId);
  const files = await loadWorkspaceBootstrapFiles(workspaceDir);
  const role = files.find((file) => file.name === DEFAULT_ROLE_FILENAME);
  if (!role || role.missing || typeof role.content !== "string") return null;
  return role.content;
}

function targetRelativePath(indexedRoot: string, indexedPath: string): string {
  const path = indexedPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (
    !path ||
    /^[A-Za-z]:\//.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`engram_indexed_path_invalid:${JSON.stringify(indexedPath)}`);
  }
  return indexedRoot === "." ? path : `${indexedRoot}/${path}`;
}

function targetRelativeDirectory(path: string): string {
  const normalised = path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (
    !normalised ||
    /^[A-Za-z]:\//.test(normalised) ||
    normalised.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`engram_target_path_invalid:${JSON.stringify(path)}`);
  }
  return `${normalised}/`;
}

function friendlyName(path: string): string {
  const normalised = path.replaceAll("\\", "/").replace(/\/+$/g, "");
  return normalised.split("/").at(-1) || normalised;
}

function contextFiles(params: {
  snapshot: Pick<MemorySpaceSnapshot, "kind" | "contracts">;
  ownerRole: string | null;
}): EngramContextFile[] {
  const files: EngramContextFile[] = [];
  if (params.snapshot.kind === "agent") {
    if (params.ownerRole === null) {
      throw new Error("engram_owner_role_missing");
    }
    files.push({
      name: "ROLE.md",
      heading: "The agent's role file is injected here:",
      content: params.ownerRole,
      toolPath: null,
    });
  }
  files.push({
    name: "READ.md",
    heading: "The Memory Space's recall-routing contract is injected here:",
    content: params.snapshot.contracts.read,
    toolPath: "READ.md",
  });
  files.push({
    name: "WRITE.md",
    heading: "The Memory Space's filing contract is injected here:",
    content: params.snapshot.contracts.write,
    toolPath: "WRITE.md",
  });
  if (params.snapshot.contracts.notes !== null) {
    files.push({
      name: "NOTES.md",
      heading: "Engram's notes for this Memory Space are injected here:",
      content: params.snapshot.contracts.notes,
      toolPath: "NOTES.md",
    });
  }
  return files;
}

export function buildEngramSessionContextEntry(params: {
  snapshot: MemorySpaceSnapshot;
  binding: EngramTargetBinding;
  ownerRole: string | null;
  idempotencyKey: string;
}): InputSystemEntry {
  const { snapshot, binding } = params;
  const files = contextFiles(params);
  const inboxPath = targetRelativeDirectory(snapshot.pending.inboxPath);
  const inboxItems = snapshot.pending.inboxEntries.map((name) => ({ name: friendlyName(name) }));
  const organizeOnceItems = snapshot.pending.organizeOnce.flatMap((zone) =>
    zone.newFiles.map((name) => ({ name: friendlyName(name) })),
  );
  let text = [
    "This is an Engram session. Process only the admitted work described below.",
    "",
    `## Admitted inbox items (${snapshot.pending.inboxEntries.length})`,
    ...(snapshot.pending.inboxEntries.length > 0
      ? snapshot.pending.inboxEntries.map(
          (name) =>
            `- ${JSON.stringify(friendlyName(name))}: scoped workspace tool path \`${inboxPath}${name.replaceAll("\\", "/")}\``,
        )
      : ["(empty)"]),
  ].join("\n");

  if (snapshot.pending.organizeOnce.length > 0) {
    text += "\n\n## Admitted organise-once items";
    for (const zone of snapshot.pending.organizeOnce) {
      text += `\n\n### ${JSON.stringify(friendlyName(zone.zone))}`;
      text += `\n\n- Manifest scoped workspace tool path: \`${targetRelativePath(binding.indexedRoot, `${zone.zone}/.organized.json`)}\``;
      for (const file of zone.newFiles) {
        text += `\n- ${JSON.stringify(friendlyName(file))}: scoped workspace tool path \`${targetRelativePath(binding.indexedRoot, file)}\`; admitted source path relative to the Fold root \`${file.replaceAll("\\", "/")}\``;
      }
    }
  }

  const writeProtocol = snapshot.contracts.writeSkill;
  if (writeProtocol) {
    text += [
      "",
      "",
      `## Canonical write protocol (${JSON.stringify(writeProtocol.name)})`,
      "",
      "This trusted bundled protocol supplies defaults. WRITE.md overrides it where the target deliberately differs.",
      "",
      `<!-- BEGIN ${writeProtocol.name} -->`,
      writeProtocol.body,
      `<!-- END ${writeProtocol.name} -->`,
    ].join("\n");
  }

  const metadata: EngramContextFileMetadata[] = [];
  text += "\n\n## Injected files";
  for (const file of files) {
    text += `\n\n## ${file.heading}\n\n### ${file.name}\n\n`;
    text += file.toolPath
      ? `Scoped workspace tool path: \`${file.toolPath}\`\n\n`
      : "Injected read-only from the owner workspace; unavailable through the scoped workspace tools.\n\n";
    text += file.content;
    metadata.push({
      name: file.name,
      content: file.content,
    });
  }

  text += [
    "",
    "",
    "## Begin",
    "",
    "Process the admitted work now. Call `memory_system_sleep_complete` exactly once when the pass is complete, partial or blocked.",
  ].join("\n");

  return {
    type: "engram-session-context",
    text,
    severity: "info",
    data: {
      memorySlug: snapshot.slug,
      files: metadata,
      inboxItems,
      organizeOnceItems,
    },
    idempotencyKey: params.idempotencyKey,
  };
}
