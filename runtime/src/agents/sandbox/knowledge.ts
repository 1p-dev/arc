/**
 * Sandboxed-agent KNOWLEDGE/ folder loader.
 *
 * On every prompt build for a sandboxed agent, read the agent's
 * workspace `KNOWLEDGE/` directory and return its content as a
 * single string ready for `appendSystemContext`. Each topic file is
 * framed with its filename so the LLM can cite the source.
 *
 * Files are loaded lexicographically. Total size is soft-capped to keep
 * the prompt bounded; oversize knowledge bases should be split into
 * topic files (and eventually trimmed via a follow-up ranking pass).
 */

import * as fs from "fs/promises";
import * as path from "path";

const SOFT_CAP_BYTES = 64 * 1024;

export interface KnowledgeLoadResult {
  content: string;
  files: string[];
  truncated: boolean;
}

export async function loadSandboxKnowledge(workspaceDir: string): Promise<KnowledgeLoadResult | null> {
  const dir = path.join(workspaceDir, "KNOWLEDGE");
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }

  const mdFiles = entries.filter((f) => f.endsWith(".md")).toSorted();
  if (mdFiles.length === 0) {
    return null;
  }

  const sections: string[] = [];
  const included: string[] = [];
  let totalBytes = 0;
  let truncated = false;

  for (const file of mdFiles) {
    let content: string;
    try {
      content = await fs.readFile(path.join(dir, file), "utf-8");
    } catch {
      continue;
    }
    if (totalBytes + content.length > SOFT_CAP_BYTES) {
      truncated = true;
      break;
    }
    sections.push(`### ${file}\n\n${content.trim()}`);
    included.push(file);
    totalBytes += content.length;
  }

  if (sections.length === 0) {
    return null;
  }

  const body = [
    "## Knowledge",
    "",
    'These topic files are authoritative for your subject. Cite by filename when it helps the user trust the answer (e.g. "per refund-policy.md").',
    "",
    sections.join("\n\n---\n\n"),
  ].join("\n");

  return { content: body, files: included, truncated };
}
