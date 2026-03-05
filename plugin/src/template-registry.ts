/**
 * Agent template registry.
 *
 * Loads bundled templates from plugin/templates/ and user templates from
 * ~/.openclaw/agent-templates/. Each template is a markdown file with YAML
 * frontmatter containing agent metadata (name, domain, capabilities, etc.).
 *
 * The markdown body becomes the agent's AGENTS.md content when an agent is
 * created from the template.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentTemplate {
  /** Filename without extension, e.g. "engineering-senior-developer" */
  id: string;
  name: string;
  domain: string;
  description: string;
  capabilities: string[];
  strengths: string;
  antiPatterns: string[];
  emoji: string;
  category: string;
  /** "bundled" (from plugin/templates/) or "user" (from ~/.openclaw/agent-templates/) */
  source: "bundled" | "user";
  /** Raw markdown body (after frontmatter) */
  body: string;
  /** Original template URL */
  sourceUrl?: string;
  /** Source project name */
  sourceProject?: string;
  /** Credit / licence line */
  credit?: string;
}

export interface AgentTemplateSummary {
  id: string;
  name: string;
  domain: string;
  description: string;
  emoji: string;
  category: string;
  source: "bundled" | "user";
  sourceUrl?: string;
  sourceProject?: string;
  credit?: string;
}

// ---------------------------------------------------------------------------
// Frontmatter parser (simple, no dependency)
// ---------------------------------------------------------------------------

function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw };

  const yamlBlock = match[1];
  const body = match[2];
  const meta: Record<string, unknown> = {};

  let currentKey: string | null = null;
  let currentArray: string[] | null = null;

  for (const line of yamlBlock.split(/\r?\n/)) {
    // Array item: "  - value"
    const arrayItem = /^\s+-\s+(.+)$/.exec(line);
    if (arrayItem && currentKey) {
      if (!currentArray) currentArray = [];
      currentArray.push(arrayItem[1].trim());
      continue;
    }

    // Flush previous array
    if (currentKey && currentArray) {
      meta[currentKey] = currentArray;
      currentArray = null;
      currentKey = null;
    }

    // Key: value
    const kv = /^(\w[\w-]*):\s*(.*)$/.exec(line);
    if (kv) {
      const key = kv[1];
      const val = kv[2].trim();
      if (val === "" || val === "[]") {
        // Might be followed by array items
        currentKey = key;
        currentArray = val === "[]" ? [] : null;
      } else {
        // Strip surrounding quotes
        meta[key] = val.replace(/^["']|["']$/g, "");
      }
    }
  }

  // Flush trailing array
  if (currentKey && currentArray) {
    meta[currentKey] = currentArray;
  }

  return { meta, body };
}

function toStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") {
    // Handle inline YAML array: [a, b, c]
    const match = /^\[(.+)]$/.exec(val);
    if (match) return match[1].split(",").map((s) => s.trim());
    return [val];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function bundledTemplatesDir(): string {
  const thisFile = new URL(import.meta.url).pathname;
  const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
  return path.resolve(path.dirname(normalised), "..", "templates");
}

function userTemplatesDir(): string {
  return path.join(os.homedir(), ".openclaw", "agent-templates");
}

async function loadTemplatesFromDir(
  dir: string,
  source: "bundled" | "user",
): Promise<AgentTemplate[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }

  const templates: AgentTemplate[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const filePath = path.join(dir, entry);
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const { meta, body } = parseFrontmatter(raw);

      const id = entry.replace(/\.md$/, "");
      templates.push({
        id,
        name: String(meta.name ?? id),
        domain: String(meta.domain ?? "general"),
        description: String(meta.description ?? ""),
        capabilities: toStringArray(meta.capabilities),
        strengths: String(meta.strengths ?? meta.description ?? ""),
        antiPatterns: toStringArray(meta.antiPatterns),
        emoji: String(meta.emoji ?? ""),
        category: String(meta.category ?? "general"),
        source,
        body: body.trim(),
        sourceUrl: meta.source_url ? String(meta.source_url) : undefined,
        sourceProject: meta.source_project ? String(meta.source_project) : undefined,
        credit: meta.credit ? String(meta.credit) : undefined,
      });
    } catch {
      // Skip unreadable files
    }
  }

  return templates;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let cachedTemplates: AgentTemplate[] | null = null;

export async function loadTemplates(forceReload = false): Promise<AgentTemplate[]> {
  if (cachedTemplates && !forceReload) return cachedTemplates;

  const [bundled, user] = await Promise.all([
    loadTemplatesFromDir(bundledTemplatesDir(), "bundled"),
    loadTemplatesFromDir(userTemplatesDir(), "user"),
  ]);

  // User templates override bundled ones with the same ID
  const byId = new Map<string, AgentTemplate>();
  for (const t of bundled) byId.set(t.id, t);
  for (const t of user) byId.set(t.id, t);

  cachedTemplates = [...byId.values()].sort((a, b) => {
    const catCmp = a.category.localeCompare(b.category);
    if (catCmp !== 0) return catCmp;
    return a.name.localeCompare(b.name);
  });

  return cachedTemplates;
}

export async function getTemplate(id: string): Promise<AgentTemplate | null> {
  const all = await loadTemplates();
  return all.find((t) => t.id === id) ?? null;
}

export function templateToSummary(t: AgentTemplate): AgentTemplateSummary {
  return {
    id: t.id,
    name: t.name,
    domain: t.domain,
    description: t.description,
    emoji: t.emoji,
    category: t.category,
    source: t.source,
    sourceUrl: t.sourceUrl,
    sourceProject: t.sourceProject,
    credit: t.credit,
  };
}

/**
 * Save a user template to ~/.openclaw/agent-templates/.
 */
export async function saveUserTemplate(
  id: string,
  meta: {
    name: string;
    domain: string;
    description: string;
    capabilities?: string[];
    strengths?: string;
    antiPatterns?: string[];
    emoji?: string;
    category?: string;
  },
  body: string,
): Promise<void> {
  const dir = userTemplatesDir();
  await fs.mkdir(dir, { recursive: true });

  const caps = meta.capabilities?.length
    ? "\ncapabilities:\n" + meta.capabilities.map((c) => `  - ${c}`).join("\n")
    : "";
  const anti = meta.antiPatterns?.length
    ? "\nantiPatterns:\n" + meta.antiPatterns.map((a) => `  - ${a}`).join("\n")
    : "";

  const frontmatter = [
    "---",
    `name: ${meta.name}`,
    `domain: ${meta.domain}`,
    `description: ${meta.description}`,
    caps,
    meta.strengths ? `strengths: "${meta.strengths}"` : "",
    anti,
    meta.emoji ? `emoji: "${meta.emoji}"` : "",
    `category: ${meta.category ?? "custom"}`,
    "---",
  ]
    .filter(Boolean)
    .join("\n");

  await fs.writeFile(
    path.join(dir, `${id}.md`),
    frontmatter + "\n" + body + "\n",
    "utf-8",
  );

  // Invalidate cache
  cachedTemplates = null;
}
