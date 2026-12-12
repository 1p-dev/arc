import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { buildAgentRequestTimeContext } from "../agents/current-time.js";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import { DEFAULT_ROLE_FILENAME, loadWorkspaceBootstrapFiles } from "../agents/workspace.js";
import { loadConfig } from "../config/config.js";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, type MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { ENGRAM_PERIODIC_CLEANUP_PENDING_KEY } from "./policy.js";
import type { EngramTargetBinding } from "./types.js";

export type EngramContextFile = {
  name: "ROLE.md" | "README.md" | "SUMMARY.md" | "RECALL.md" | "READ.md" | "WRITE.md" | "NOTES.md" | "engram-clean.md";
  heading: string;
  content: string;
  toolPath: "README.md" | "SUMMARY.md" | "RECALL.md" | "READ.md" | "WRITE.md" | "NOTES.md" | null;
  sourcePath?: string;
  readOnly?: boolean;
};

export type EngramContextFileMetadata = Pick<EngramContextFile, "name" | "content">;

export type EngramOwnerRole = {
  content: string;
  sourcePath: string;
};

export type EngramOwnerRoleLoader = (agentId: string) => Promise<EngramOwnerRole | null>;

export async function loadEngramOwnerRole(agentId: string): Promise<EngramOwnerRole | null> {
  const workspaceDir = resolveAgentWorkspaceDir(loadConfig(), agentId);
  const files = await loadWorkspaceBootstrapFiles(workspaceDir);
  const role = files.find((file) => file.name === DEFAULT_ROLE_FILENAME);
  if (!role || role.missing || typeof role.content !== "string") {
    return null;
  }
  return { content: role.content, sourcePath: role.path };
}

function targetRelativePath(indexedRoot: string, indexedPath: string): string {
  const path = indexedPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!path || /^[A-Za-z]:\//.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")) {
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

function displayDirectory(path: string): string {
  return path === "." ? "." : `${path.replace(/\/+$/g, "")}/`;
}

function contextFiles(params: {
  snapshot: Pick<MemorySpaceSnapshot, "kind" | "contracts">;
  ownerRole: EngramOwnerRole | null;
  cleanupInstructions: string | null;
}): EngramContextFile[] {
  const files: EngramContextFile[] = [];
  if (params.snapshot.kind === "agent") {
    if (params.ownerRole === null) {
      throw new Error("engram_owner_role_missing");
    }
    files.push({
      name: "ROLE.md",
      heading: "The agent's role file is injected here:",
      content: params.ownerRole.content,
      toolPath: null,
      sourcePath: params.ownerRole.sourcePath,
    });
  }
  files.push({
    name: "README.md",
    heading: "The Memory Space's identity and purpose file is injected here:",
    content: params.snapshot.contracts.readme,
    toolPath: "README.md",
    readOnly: true,
  });
  if (params.snapshot.contracts.summary !== null) {
    files.push({
      name: "SUMMARY.md",
      heading: "The Memory Space's canonical agent-search description is injected here:",
      content: params.snapshot.contracts.summary,
      toolPath: "SUMMARY.md",
    });
  }
  if (typeof params.snapshot.contracts.recall === "string") {
    files.push({
      name: "RECALL.md",
      heading: "The Memory Space's compact curated recall index is injected here:",
      content: params.snapshot.contracts.recall,
      toolPath: "RECALL.md",
    });
  }
  files.push({
    name: "READ.md",
    heading: "The Memory Space's purpose and remember/recall guidance is injected here:",
    content: params.snapshot.contracts.read,
    toolPath: "READ.md",
  });
  files.push({
    name: "WRITE.md",
    heading: "The Memory Space's intake and retrievable-note guidance is injected here:",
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
  if (params.cleanupInstructions) {
    files.push({
      name: "engram-clean.md",
      heading: "The read-only cleanup instructions for this run are injected here:",
      content: params.cleanupInstructions,
      toolPath: null,
    });
  }
  return files;
}

export function buildEngramSessionContextEntry(params: {
  snapshot: MemorySpaceSnapshot;
  binding: EngramTargetBinding;
  ownerRole: EngramOwnerRole | null;
  cleanupInstructions?: string | null;
  totalPendingInboxFiles?: number;
  idempotencyKey: string;
  requestTimestampMs: number;
}): InputSystemEntry {
  const { snapshot, binding } = params;
  const cleanupInstructions = params.cleanupInstructions?.trim() || null;
  const cleanupMode = cleanupInstructions
    ? snapshot.pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY)
      ? "first_sleep"
      : snapshot.pending.pendingKeys.includes(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY)
        ? "periodic"
        : "cleanup"
    : null;
  const files = contextFiles({
    snapshot,
    ownerRole: params.ownerRole,
    cleanupInstructions,
  });
  const inboxPath = targetRelativeDirectory(snapshot.pending.inboxPath);
  const inboxItems = snapshot.pending.inboxEntries.map((entry) => {
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw new Error(`engram_inbox_size_invalid:${JSON.stringify(entry.name)}`);
    }
    return { name: friendlyName(entry.name), sizeBytes: entry.sizeBytes };
  });
  const organizeOnceItems = snapshot.pending.organizeOnce.flatMap((zone) =>
    zone.newFiles.map((name) => ({ name: friendlyName(name) })),
  );
  let text = [
    cleanupMode === "first_sleep"
      ? "This is the Memory Space's initial Engram cleanup. Follow the cleanup instructions: remove stale or speculative structure, process only the admitted work described below, then establish its useful contracts and final shape."
      : cleanupMode === "periodic"
        ? "This is a periodic Engram cleanup session. Clean the Memory Space first under the cleanup instructions, then process only the admitted work described below."
        : cleanupMode === "cleanup"
          ? "This is an Engram cleanup session. Clean the Memory Space first under the cleanup instructions, then process only the admitted work described below."
          : "This is an Engram session. Process only the admitted work described below.",
    "",
    `## Admitted inbox items (${snapshot.pending.inboxEntries.length})`,
    ...(params.totalPendingInboxFiles !== undefined &&
    params.totalPendingInboxFiles > snapshot.pending.inboxEntries.length
      ? [
          `(${params.totalPendingInboxFiles - snapshot.pending.inboxEntries.length} more pending inbox item(s) are deferred to later runs; process only the items listed below.)`,
        ]
      : []),
    ...(snapshot.pending.inboxEntries.length > 0
      ? snapshot.pending.inboxEntries.map(
          (entry) =>
            `- ${JSON.stringify(friendlyName(entry.name))} (${entry.sizeBytes} bytes at launch): scoped workspace tool path \`${inboxPath}${entry.name.replaceAll("\\", "/")}\``,
        )
      : ["(empty)"]),
  ].join("\n");

  text += [
    "",
    "",
    "## Writable zone policy",
    "",
    `- Fold-indexed root: \`${displayDirectory(binding.indexedRoot)}\`.`,
    "- These are the effective policies for this run; mounted zones already appear as `untouched`.",
    binding.zoneRootsExplicit === false
      ? "- These are compatibility fallback policies, not permanent directory roots. Empty fallback roots may be deleted; `inbox/` and `library/` remain reserved."
      : "- Explicitly configured zone roots are permanent boundaries. Never probe or delete one, even when it is empty.",
    ...binding.zones.map((zone) => {
      const zonePath = targetRelativePath(binding.indexedRoot, zone.path);
      return `- \`${zone.path === "*" ? zonePath : displayDirectory(zonePath)}\`: \`${zone.policy}\``;
    }),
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

  const metadata: EngramContextFileMetadata[] = [];
  text += "\n\n## Injected files";
  for (const file of files) {
    text += `\n\n## ${file.heading}\n\n### ${file.name}\n\n`;
    if (file.toolPath) {
      text += `Scoped workspace tool path: \`${file.toolPath}\`\n\n`;
      if (file.readOnly) {
        text += "This file is read-only in this run.\n\n";
      }
    } else {
      if (file.sourcePath) {
        text += `Read-only source path: ${JSON.stringify(file.sourcePath)}.\n\n`;
      }
      text += "Injected read-only; unavailable through the scoped workspace tools.\n\n";
    }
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
    cleanupInstructions
      ? "Follow `engram-clean.md`: clean first, then process the admitted work. Call `memory_system_sleep_complete` exactly once after both parts are complete, partial or blocked."
      : "Process the admitted work now. Call `memory_system_sleep_complete` exactly once when the pass is complete, partial or blocked.",
  ].join("\n");
  text += `\n\n${buildAgentRequestTimeContext(params.requestTimestampMs, operatorTimeZoneForTurn({ agentId: ENGRAM_AGENT_ID }))}`;

  return {
    type: "engram-session-context",
    text,
    severity: "info",
    data: {
      memorySlug: snapshot.slug,
      files: metadata,
      inboxItems,
      organizeOnceItems,
      cleanupDue: cleanupInstructions !== null,
      cleanupMode,
    },
    idempotencyKey: params.idempotencyKey,
  };
}
