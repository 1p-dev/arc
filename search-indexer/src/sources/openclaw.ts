import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SearchDocument } from "../types.js";
import { parseFrontmatter } from "../frontmatter.js";
import {
  loadOpenClawConfig,
  resolveAgentIds,
  resolveAgentWorkspaceDir,
  type OpenClawConfigLite,
} from "../openclaw-config.js";

/** Re-read agent documents only. */
export function readOpenClawAgentDocuments(params: {
  configPath: string;
  stateDir: string;
}): SearchDocument[] {
  const config = loadOpenClawConfig(params.configPath);
  const configUpdatedAt = safeFileMtimeIso(params.configPath);
  return readAgentDocuments({ config, stateDir: params.stateDir, configUpdatedAt });
}

/** Re-read skill documents only. */
export function readOpenClawSkillDocuments(params: {
  configPath: string;
  stateDir: string;
  homeDir?: string;
}): SearchDocument[] {
  const config = loadOpenClawConfig(params.configPath);
  return readSkillDocuments({ config, stateDir: params.stateDir, homeDir: params.homeDir });
}

function readAgentDocuments(params: {
  config: OpenClawConfigLite;
  stateDir: string;
  configUpdatedAt?: string;
}): SearchDocument[] {
  const docs: SearchDocument[] = [];
  for (const agentId of resolveAgentIds(params.config)) {
    const entry = (params.config.agents?.list ?? []).find(
      (item) => item.id?.trim().toLowerCase() === agentId,
    );
    const title = entry?.name?.trim() || entry?.identity?.name?.trim() || agentId;
    const body = [
      entry?.name,
      entry?.identity?.name,
      entry?.identity?.theme,
      entry?.identity?.emoji,
      entry?.workspace,
      entry ? JSON.stringify(entry) : undefined,
    ]
      .filter(Boolean)
      .join("\n");
    docs.push({
      id: `agent:${agentId}`,
      type: "agent",
      source_id: agentId,
      title,
      body,
      scope_key: `agent:${agentId}`,
      updated_at: params.configUpdatedAt,
      agent_id: agentId,
      tags: ["agent"],
    });
  }
  return docs;
}

function readSkillDocuments(params: {
  config: OpenClawConfigLite;
  stateDir: string;
  homeDir?: string;
}): SearchDocument[] {
  const docs: SearchDocument[] = [];
  const seen = new Set<string>();
  const skillRoots = resolveSkillRoots(params);

  for (const root of skillRoots) {
    if (!root || !fs.existsSync(root)) continue;
    for (const skillFile of findSkillFiles(root)) {
      const raw = safeReadUtf8(skillFile);
      if (!raw) continue;
      const frontmatter = parseFrontmatter(raw);
      const skillDir = path.dirname(skillFile);
      const skillName = path.basename(skillDir);
      if (seen.has(skillName)) continue;
      seen.add(skillName);

      const title = skillName;
      const description = extractSkillDescription(raw);
      const skillUpdatedAt = safeFileMtimeIso(skillFile);
      const body = [
        extractSkillTitle(raw),
        description,
        stringField(frontmatter.description),
        stringField(frontmatter.emoji),
        stringField(frontmatter.homepage),
        stringField(frontmatter["primary-env"]),
        stringField(frontmatter["skill-key"]),
        extractSearchableMarkdown(raw),
      ]
        .filter(Boolean)
        .join("\n");

      docs.push({
        id: `skill:${skillName}`,
        type: "skill",
        source_id: skillName,
        title,
        body,
        scope_key: `skill:${skillName}`,
        updated_at: skillUpdatedAt,
        skill_key: stringField(frontmatter["skill-key"]) || skillName,
        tags: ["skill", sourceTagForSkillPath(root, skillFile)],
      });
    }
  }

  return docs;
}

function resolveSkillRoots(params: {
  config: OpenClawConfigLite;
  stateDir: string;
  homeDir?: string;
}): string[] {
  const roots = new Set<string>();
  roots.add(path.join(params.stateDir, "skills"));

  for (const agentId of resolveAgentIds(params.config)) {
    const workspaceDir = resolveAgentWorkspaceDir({
      config: params.config,
      stateDir: params.stateDir,
      agentId,
    });
    roots.add(path.join(workspaceDir, "skills"));
    roots.add(path.join(workspaceDir, ".agents", "skills"));
  }

  for (const extraDir of params.config.skills?.load?.extraDirs ?? []) {
    const trimmed = extraDir.trim();
    if (trimmed) roots.add(path.resolve(trimmed));
  }

  const home = params.homeDir?.trim() || process.env.SEARCH_INDEXER_HOME_DIR?.trim() || os.homedir();
  roots.add(path.join(home, ".agents", "skills"));

  return [...roots];
}

function findSkillFiles(root: string): string[] {
  const results: string[] = [];
  if (fs.existsSync(path.join(root, "SKILL.md"))) {
    results.push(path.join(root, "SKILL.md"));
  }
  for (const entry of safeReadDir(root)) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(root, entry.name, "SKILL.md");
    if (fs.existsSync(nested)) results.push(nested);
  }
  return results;
}

function safeReadDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeReadUtf8(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function safeFileMtimeIso(filePath: string): string | undefined {
  try {
    return fs.statSync(filePath).mtime.toISOString();
  } catch {
    return undefined;
  }
}

function extractSkillDescription(raw: string): string {
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const lines = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => !line.startsWith("#")) ?? "";
}

function extractSkillTitle(raw: string): string | undefined {
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const titleLine = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("# "));
  return titleLine?.replace(/^#\s+/, "").trim() || undefined;
}

function extractSearchableMarkdown(raw: string): string {
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  return stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("#"))
    .slice(0, 20)
    .join("\n");
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sourceTagForSkillPath(root: string, filePath: string): string {
  const normalized = `${root} ${filePath}`.toLowerCase();
  if (normalized.includes(".agents")) return "agents-skills";
  if (normalized.includes("/skills") || normalized.includes("\\skills")) return "skills";
  return "skill";
}
