import fs from "node:fs";
import path from "node:path";
import type { SearchDocument } from "../types.js";
import { parseFrontmatter } from "../frontmatter.js";
import {
  BOOTSTRAP_AGENT_ID,
  readAgentRoster,
  resolveAgentsDir,
  type AgentRoster,
  type RegisteredAgent,
} from "../agent-roster.js";
import {
  loadPlayerOneConfig,
  resolveAgentWorkspaceDir,
  type PlayerOneConfigLite,
} from "../player-one-config.js";

export type PlayerOneAgentDocuments = {
  documents: SearchDocument[];
  /** One line per agent file that was skipped, for the run's error summary. */
  issues: string[];
  /**
   * Agents whose indexed document must stay exactly as it is this run: each
   * one whose registration file is there but unusable, and the bootstrap
   * `main` when that is the only answer left (see readPlayerOneAgentDocuments).
   */
  keepIds: string[];
};

/**
 * Re-read agent documents only: one per agent the runtime registers (see
 * agent-roster.ts). Throws only when 1p.json or the agents directory cannot be
 * read at all; one bad agent file is reported, never thrown.
 */
export function readPlayerOneAgentDocuments(params: {
  configPath: string;
  stateDir: string;
}): PlayerOneAgentDocuments {
  const config = loadPlayerOneConfig(params.configPath);
  const roster = readAgentRoster({ stateDir: params.stateDir, list: config.agents?.list });
  // Files are there but none could be used, so the runtime falls back to the
  // bootstrap `main` with no entry. Indexing that would overwrite main's last
  // good document with an empty one, on a single-agent host whose only file
  // is half-written. A broken registration is not proof that nothing is
  // registered, so the index changes no agent at all until the files read.
  if (roster.bootstrap && roster.failedIds.length > 0) {
    return { documents: [], issues: roster.issues, keepIds: [...roster.failedIds, BOOTSTRAP_AGENT_ID] };
  }
  const configUpdatedAt = safeFileMtimeIso(params.configPath);
  return {
    documents: roster.agents.map((agent) => buildAgentDocument({ agent, stateDir: params.stateDir, configUpdatedAt })),
    issues: roster.issues,
    keepIds: roster.failedIds,
  };
}

export type PlayerOneSkillDocuments = {
  documents: SearchDocument[];
  /**
   * Agents whose registration file is there but unusable. Where their
   * workspaces are is unknown, so while any is named the skills found are not
   * the whole set, and no skill may be deleted for having gone missing.
   */
  failedAgentIds: string[];
  /** The roster's issue lines, for a caller that has not reported them already. */
  agentIssues: string[];
};

/** Re-read skill documents only. */
export function readPlayerOneSkillDocuments(params: {
  configPath: string;
  stateDir: string;
  configHome: string;
  homeDir: string;
}): PlayerOneSkillDocuments {
  const config = loadPlayerOneConfig(params.configPath);
  const roster = readAgentRoster({ stateDir: params.stateDir, list: config.agents?.list });
  return {
    documents: readSkillDocuments({
      config,
      roster,
      stateDir: params.stateDir,
      configHome: params.configHome,
      homeDir: params.homeDir,
    }),
    failedAgentIds: roster.failedIds,
    agentIssues: roster.issues,
  };
}

/**
 * The searchable fields are picked by name. A registration entry also carries
 * runtime config such as `sandbox.docker.env`, so it is never serialised whole.
 */
function buildAgentDocument(params: {
  agent: RegisteredAgent;
  stateDir: string;
  configUpdatedAt?: string;
}): SearchDocument {
  const { id, entry, filePath } = params.agent;
  const identity = isRecord(entry.identity) ? entry.identity : {};
  const profilePath = path.join(resolveAgentsDir(params.stateDir), id, "profile.json");
  const profile = readAgentProfile(profilePath);
  const title = stringField(entry.name) || stringField(identity.name) || id;
  const body = [
    stringField(entry.name),
    stringField(identity.name),
    stringField(identity.theme),
    stringField(identity.emoji),
    stringField(entry.emoji),
    stringField(entry.workspace),
    stringField(profile.description),
    stringField(profile.role),
    stringField(profile.domain),
    ...stringList(profile.capabilities),
    stringField(profile.strengths),
    ...stringList(profile.searchKeywords),
  ]
    .filter(Boolean)
    .join("\n");
  return {
    id: `agent:${id}`,
    type: "agent",
    source_id: id,
    title,
    body,
    scope_key: `agent:${id}`,
    updated_at: latestIso(
      filePath ? safeFileMtimeIso(filePath) : params.configUpdatedAt,
      safeFileMtimeIso(profilePath),
    ),
    agent_id: id,
    tags: ["agent"],
  };
}

/**
 * The capability card the runtime keeps beside the registration
 * (runtime/src/agents/agent-registry.ts). Optional, and a bad one degrades to
 * none, as it does in the runtime.
 */
function readAgentProfile(profilePath: string): Record<string, unknown> {
  const raw = safeReadUtf8(profilePath);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readSkillDocuments(params: {
  config: PlayerOneConfigLite;
  roster: AgentRoster;
  stateDir: string;
  configHome: string;
  homeDir: string;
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
  config: PlayerOneConfigLite;
  roster: AgentRoster;
  stateDir: string;
  configHome: string;
  homeDir: string;
}): string[] {
  const roots = new Set<string>();
  // The CONFIG HOME, not the state dir. skills-sync writes the managed tree
  // through the runtime's config-home resolver, and on every container deploy
  // the state dir is a different directory that holds no skills at all -- so
  // this line used to index nothing on a tenant and the platform's search
  // could not find a single shipped skill (#751). Custom skills survived only
  // because they arrive through the `extraDirs` branch below.
  roots.add(path.join(params.configHome, "skills"));

  for (const agent of params.roster.agents) {
    const workspaceDir = resolveAgentWorkspaceDir({
      config: params.config,
      stateDir: params.stateDir,
      agent,
      defaultAgentId: params.roster.defaultId,
    });
    roots.add(path.join(workspaceDir, "skills"));
    roots.add(path.join(workspaceDir, ".agents", "skills"));
  }

  for (const extraDir of params.config.skills?.load?.extraDirs ?? []) {
    const trimmed = extraDir.trim();
    if (trimmed) roots.add(path.resolve(trimmed));
  }

  // The RUNTIME user's personal agents tree, which the runtime reads off its
  // own home. This process has a different home, so the value is carried on the
  // loaded config from the variable the launcher sets, and never read from the
  // environment a second time here: two readers of one variable is how they
  // come to disagree.
  roots.add(path.join(params.homeDir, ".agents", "skills"));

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

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((item) => stringField(item) ?? []) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The later of two ISO timestamps, or whichever one there is. */
function latestIso(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || !b) return a ?? b;
  return a >= b ? a : b;
}

function sourceTagForSkillPath(root: string, filePath: string): string {
  const normalized = `${root} ${filePath}`.toLowerCase();
  if (normalized.includes(".agents")) return "agents-skills";
  if (normalized.includes("/skills") || normalized.includes("\\skills")) return "skills";
  return "skill";
}
