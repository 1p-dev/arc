/**
 * Agent template registry.
 *
 * Loads two forms of agent templates from both bundled and user directories:
 *
 * 1. **Simple templates** (single markdown file with YAML frontmatter). The
 *    body becomes ROLE.md. No skills/tools/knowledge ship with the template.
 *
 *        runtime/assets/templates/<slug>.md
 *        ~/.1p/agent-templates/<slug>.md
 *
 * 2. **Pack templates** (directory with `template.yaml` + `ROLE.md` +
 *    optional `skills.yaml`, `tools.yaml`, `KNOWLEDGE/`). Richer shape for
 *    templates that ship with pre-wired skills, dynamic tools, a knowledge
 *    corpus, sandbox flags, channel bindings, etc.
 *
 *        runtime/assets/templates/packs/<slug>/
 *        ~/.1p/agent-templates/packs/<slug>/
 *
 * Both forms merge into one `AgentTemplate[]` catalogue. User entries take
 * precedence over bundled ones on id collision. Packs take precedence over
 * simple templates on id collision.
 *
 * See private-repo/1p/plans/forge-redesign/PLAN.md for the full format spec.
 */

import * as fs from "fs/promises";
import { existsSync } from "node:fs";
import * as path from "path";
import { parse as parseYaml } from "yaml";
import { resolvePlayerOneBundledTemplatesDir } from "../canon/bundled-templates.js";
import { playerOneConfigHomePath as configHomePath } from "../canon/paths.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentTemplate {
  /** Filename without extension for simple templates, or directory name
   *  for packs. e.g. "engineering-senior-developer" or
   *  "customer-support-telegram". */
  id: string;
  /** Friendly personal label for the agent (e.g. "Jake"). Trivially editable
   *  by the operator. Distinct from the structural `title`. For back-compat
   *  with simple templates that only have a `name` field, this may hold
   *  the role label ("Senior Developer") until the operator personalises it. */
  name: string;
  /** Structural role label (e.g. "Coder", "Writer", "Customer Support"). */
  title: string;
  domain: string;
  description: string;
  capabilities: string[];
  strengths: string;
  antiPatterns: string[];
  emoji: string;
  category: string;
  /** "bundled" (from runtime/assets/templates/) or "user" (from ~/.1p/agent-templates/) */
  source: "bundled" | "user";
  /** "simple" (single .md file) or "pack" (directory with template.yaml + friends). */
  format: "simple" | "pack";
  /** Raw markdown body -- becomes the new agent's ROLE.md. */
  body: string;
  /** Original template URL */
  sourceUrl?: string;
  /** Source project name */
  sourceProject?: string;
  /** Credit / licence line */
  credit?: string;
  /** Index-time search aliases (operator-language synonyms: "vacation",
   *  "airfare", "trip planning" on a travel pack). Written once at pack
   *  authoring / forge time, scored at high weight by the template search so
   *  a user's phrasing hits even when no role/description token matches. */
  searchKeywords?: string[];

  // ---------------------------------------------------------------------
  // Pack-only fields (undefined for simple templates)
  // ---------------------------------------------------------------------

  /** True if this template creates a sandboxed (customer-facing) agent. */
  sandbox?: boolean;
  /** Primary channel binding the pack is designed for (telegram / whatsapp / email / web / none). */
  channel?: string;
  /** Owner agent id (defaults to "main" when sandbox=true). */
  owner?: string;
  /** Skills to force-load / hint on the new agent. The `meta` map
   *  carries the per-skill name/description/emoji surfaced from each
   *  `skills/<slug>/SKILL.md` in the pack, so the Forge preview card
   *  can render skills as friendly cards instead of bare slugs. */
  skills?: {
    forceLoaded?: string[];
    hinted?: string[];
    meta?: Record<string, { name?: string; description?: string; emoji?: string }>;
  };
  /** Dynamic tool definitions bundled with the pack (unparsed YAML array
   *  -- tool-author walks the operator through installing them). */
  tools?: unknown[];
  /** Knowledge files bundled with the pack. Each entry is `{ path, content }`
   *  where `path` is relative to the new agent's workspace (e.g. "KNOWLEDGE/faq.md")
   *  and `content` is the file contents verbatim. */
  knowledge?: Array<{ path: string; content: string }>;
  /** Avatar image (data URL). Loaded from `<pack>/avatar.webp` or
   *  `<pack>/avatar.png` if present. The Forge gallery renders this
   *  directly and it's copied into the agent's workspace at commit time. */
  avatarDataUrl?: string;
  /** Apparent gender of the pack avatar, from `<pack>/avatar.json`. */
  avatarGender?: "male" | "female" | "androgynous";
  /** One-line visual description of the pack avatar, from `<pack>/avatar.json`. */
  avatarDescription?: string;
  /** ROLE.md decomposed into top-level `#` sections so the Forge card can
   *  render each block separately (e.g. Personality / Approach / Role).
   *  Order preserved via `sectionOrder`. Content is the markdown body of
   *  each section, minus its heading. */
  roleSections?: Record<string, string>;
  sectionOrder?: string[];
}

export interface AgentTemplateSummary {
  id: string;
  name: string;
  title: string;
  domain: string;
  description: string;
  emoji: string;
  category: string;
  source: "bundled" | "user";
  format: "simple" | "pack";
  sandbox?: boolean;
  sourceUrl?: string;
  sourceProject?: string;
  credit?: string;
  /** Inlined avatar data URL for gallery rendering (packs only). */
  avatarDataUrl?: string;
  /** Lowercased, length-bounded haystack of the template's content
   *  (description, capabilities, strengths, skills, role sections, knowledge,
   *  body...) so the gallery search bar can fuzzy-match on content without
   *  fetching each full template. Built in `templateToSummary` from fields
   *  already in memory -- no extra file reads. */
  searchText?: string;

  // ---------------------------------------------------------------------
  // Rich text fields for template search + section rendering. Small text,
  // carried in the pre-built gallery index so the forge_templates search
  // provider can score field-by-field and render full catalogue sections
  // without loading the avatar-heavy full templates. See ForgeTemplateLite.
  // ---------------------------------------------------------------------
  strengths?: string;
  capabilities?: string[];
  antiPatterns?: string[];
  channel?: string;
  skills?: {
    forceLoaded?: string[];
    hinted?: string[];
    meta?: Record<string, { name?: string; description?: string; emoji?: string }>;
  };
  /** Workspace-relative paths of the pack's bundled knowledge files
   *  (paths only, never content -- content stays in the full template). */
  knowledgePaths?: string[];
  /** Index-time search aliases -- see AgentTemplate.searchKeywords. */
  searchKeywords?: string[];
}

/**
 * Avatar-free projection of a template: everything the forge_templates
 * search provider needs to score a query field-by-field AND render the
 * full catalogue section for a hit -- and nothing heavy. No avatarDataUrl
 * (~28KB base64 per pack), no searchText blob, no body/roleSections, no
 * knowledge content.
 *
 * Both `AgentTemplate` and (post-`build:index`) `AgentTemplateSummary`
 * satisfy this shape structurally, so the scorer keeps compiling against
 * synthetic full templates in tests.
 */
export interface ForgeTemplateLite {
  id: string;
  name: string;
  title: string;
  domain: string;
  description: string;
  emoji: string;
  category: string;
  source: "bundled" | "user";
  strengths?: string;
  capabilities?: string[];
  antiPatterns?: string[];
  sandbox?: boolean;
  channel?: string;
  skills?: {
    forceLoaded?: string[];
    hinted?: string[];
    meta?: Record<string, { name?: string; description?: string; emoji?: string }>;
  };
  knowledgePaths?: string[];
  /** Index-time search aliases -- see AgentTemplate.searchKeywords. */
  searchKeywords?: string[];
}

// ---------------------------------------------------------------------------
// Frontmatter parser (simple, no dependency)
// ---------------------------------------------------------------------------

function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!match) {
    return { meta: {}, body: raw };
  }

  const yamlBlock = match[1];
  const body = match[2];
  const meta: Record<string, unknown> = {};

  let currentKey: string | null = null;
  let currentArray: string[] | null = null;

  for (const line of yamlBlock.split(/\r?\n/)) {
    // Array item: "  - value"
    const arrayItem = /^\s+-\s+(.+)$/.exec(line);
    if (arrayItem && currentKey) {
      if (!currentArray) {
        currentArray = [];
      }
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
  if (Array.isArray(val)) {
    return val.map(String);
  }
  if (typeof val === "string") {
    // Handle inline YAML array: [a, b, c]
    const match = /^\[(.+)]$/.exec(val);
    if (match) {
      return match[1].split(",").map((s) => s.trim());
    }
    return [val];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export function bundledTemplatesDir(): string {
  // Build-time override: the index pre-builder (build-gallery-index.mjs) sets
  // this because it loads this module as CJS and points it at the gallery it
  // is building the index for. EXISTENCE-CHECKED, like the three flowdown
  // content overrides: an override naming a directory that is gone must fall
  // through to the canon, not serve an empty gallery. A stale Apr-23 systemd
  // drop-in pointing at the retired $EXT/templates did exactly that on mai
  // when ruling R4's convergence removed the directory -- 0 of 77 templates,
  // createFromTemplate blocked (verify-77 D1).
  const override = process.env.AGENCY_BUNDLED_TEMPLATES_DIR;
  if (override && existsSync(override)) {
    return override;
  }
  // Otherwise the canon answers, for all three install layouts. This module
  // used to find the gallery by adjacency to itself, which was true only while
  // it lived inside the plugin bundle; from the runtime that resolves a
  // directory no install has, and an absent gallery is indistinguishable from
  // an empty one.
  return resolvePlayerOneBundledTemplatesDir();
}

function userTemplatesDir(): string {
  return configHomePath("agent-templates");
}

/** Loader options. `lite` skips heavy reads (avatar base64, KNOWLEDGE file
 *  contents) that the avatar-free `ForgeTemplateLite` shape discards anyway --
 *  used by the per-call template-search scan so it doesn't re-read every user
 *  pack's images and knowledge corpus on every context_search. */
type LoadOpts = { lite?: boolean };

async function loadTemplatesFromDir(
  dir: string,
  source: "bundled" | "user",
  opts: LoadOpts = {},
): Promise<AgentTemplate[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }

  const templates: AgentTemplate[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".md")) {
      continue;
    }
    const filePath = path.join(dir, entry);
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const { meta, body } = parseFrontmatter(raw);

      const id = entry.replace(/\.md$/, "");
      // Simple templates historically use `name` for the role label
      // (e.g. "AI Engineer"). Interpret that as `title` for back-compat;
      // leave `name` holding the same value so existing UI keeps rendering.
      // Operators personalise the friendly name at create time in the Forge.
      const roleLabel = textFromUnknown(meta.title ?? meta.name ?? id);
      // Check for a co-located avatar image (<slug>.webp / .png / .jpg).
      // Skipped in lite mode -- the lite shape has no avatar.
      let avatarDataUrl: string | undefined;
      if (!opts.lite) {
        for (const [ext, mime] of [
          [".webp", "image/webp"],
          [".png", "image/png"],
          [".jpg", "image/jpeg"],
          [".jpeg", "image/jpeg"],
        ] as const) {
          try {
            const buf = await fs.readFile(path.join(dir, id + ext));
            avatarDataUrl = `data:${mime};base64,${buf.toString("base64")}`;
            break;
          } catch {
            // try next
          }
        }
      }

      templates.push({
        id,
        name: textFromUnknown(meta.name ?? id),
        title: roleLabel,
        domain: textFromUnknown(meta.domain ?? "general"),
        description: textFromUnknown(meta.description ?? ""),
        capabilities: toStringArray(meta.capabilities),
        strengths: textFromUnknown(meta.strengths ?? meta.description ?? ""),
        antiPatterns: toStringArray(meta.antiPatterns),
        emoji: textFromUnknown(meta.emoji ?? ""),
        category: textFromUnknown(meta.category ?? "general"),
        source,
        format: "simple",
        body: body.trim(),
        sourceUrl: meta.source_url ? textFromUnknown(meta.source_url) : undefined,
        sourceProject: meta.source_project ? textFromUnknown(meta.source_project) : undefined,
        credit: meta.credit ? textFromUnknown(meta.credit) : undefined,
        searchKeywords: (() => {
          const kw = toStringArray(meta.searchKeywords ?? meta.search_keywords);
          return kw.length > 0 ? kw : undefined;
        })(),
        avatarDataUrl,
      });
    } catch {
      // Skip unreadable files
    }
  }

  return templates;
}

// ---------------------------------------------------------------------------
// Pack loader (directory form under packs/<slug>/)
// ---------------------------------------------------------------------------

/**
 * Recursively walk a directory, returning each file's path relative to `root`
 * and its UTF-8 contents. Used for KNOWLEDGE/ corpus loading. Caps at 256 files
 * and skips anything that isn't plain text (UTF-8 decode failures are silently
 * dropped). Safety ignore: dotfiles and dotdirs are skipped.
 */
async function walkTextFiles(root: string, relPrefix = ""): Promise<Array<{ path: string; content: string }>> {
  const out: Array<{ path: string; content: string }> = [];
  let entries: { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) {
      continue;
    }
    const abs = path.join(root, e.name);
    const rel = relPrefix ? path.posix.join(relPrefix, e.name) : e.name;
    if (e.isDirectory()) {
      const nested = await walkTextFiles(abs, rel);
      out.push(...nested);
    } else if (e.isFile()) {
      try {
        const content = await fs.readFile(abs, "utf-8");
        out.push({ path: rel, content });
      } catch {
        // skip non-text / unreadable
      }
    }
    if (out.length >= 256) {
      break;
    }
  }
  return out;
}

/**
 * Paths-only variant of {@link walkTextFiles}: lists KNOWLEDGE file paths
 * without reading any content. Used by the `lite` pack loader, which only
 * needs `knowledgePaths` -- reading the full corpus just to discard it made
 * every template-search scan pay unbounded IO per user pack.
 */
async function walkFilePaths(root: string, relPrefix = ""): Promise<string[]> {
  const out: string[] = [];
  let entries: { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) {
      continue;
    }
    const abs = path.join(root, e.name);
    const rel = relPrefix ? path.posix.join(relPrefix, e.name) : e.name;
    if (e.isDirectory()) {
      out.push(...(await walkFilePaths(abs, rel)));
    } else if (e.isFile()) {
      out.push(rel);
    }
    if (out.length >= 256) {
      break;
    }
  }
  return out;
}

/**
 * Split a ROLE.md body on top-level `#` headings into named sections.
 * Returns `{ sections, order }` where `sections[name]` is the body under
 * that heading (minus the heading line itself) and `order` is the
 * heading names in document order. Content before the first `#` heading
 * is stored under the key "_preamble".
 *
 * Round-trippable: `renderRoleSections(sections, order) === body.trim()`
 * up to whitespace.
 */
export function parseRoleSections(body: string): { sections: Record<string, string>; order: string[] } {
  const lines = body.split(/\r?\n/);
  const sections: Record<string, string> = {};
  const order: string[] = [];

  let currentKey = "_preamble";
  let buffer: string[] = [];

  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text || currentKey !== "_preamble") {
      sections[currentKey] = text;
      if (!order.includes(currentKey)) {
        order.push(currentKey);
      }
    }
    buffer = [];
  };

  for (const line of lines) {
    const heading = /^# +(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      currentKey = heading[1].trim();
      continue;
    }
    buffer.push(line);
  }
  flush();

  return { sections, order };
}

/**
 * Inverse of `parseRoleSections`: compose a ROLE.md body back from its
 * named sections + order. Missing sections are silently dropped.
 */
export function renderRoleSections(sections: Record<string, string>, order: string[]): string {
  const out: string[] = [];
  for (const key of order) {
    const content = sections[key];
    if (content === undefined) {
      continue;
    }
    if (key === "_preamble") {
      if (content.trim()) {
        out.push(content.trim());
      }
      continue;
    }
    out.push(`# ${key}\n\n${content.trim()}`);
  }
  return out.join("\n\n");
}

/**
 * Try to load a pack-level avatar image as a data URL. Returns undefined
 * if no `avatar.webp` or `avatar.png` exists in the pack directory.
 */
async function loadPackAvatar(packDir: string): Promise<string | undefined> {
  for (const [fileName, mime] of [
    ["avatar.webp", "image/webp"],
    ["avatar.png", "image/png"],
    ["avatar.jpg", "image/jpeg"],
    ["avatar.jpeg", "image/jpeg"],
  ] as const) {
    try {
      const buf = await fs.readFile(path.join(packDir, fileName));
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {
      // try next
    }
  }
  return undefined;
}

/**
 * Read a pack's `avatar.json` (name / gender / description) if present.
 * Returns undefined for packs that don't ship one.
 */
async function loadPackAvatarMeta(
  packDir: string,
): Promise<{ gender?: "male" | "female" | "androgynous"; description?: string } | undefined> {
  try {
    const raw = await fs.readFile(path.join(packDir, "avatar.json"), "utf-8");
    const parsed = JSON.parse(raw) as { gender?: unknown; description?: unknown };
    const gender = ["male", "female", "androgynous"].includes(String(parsed.gender))
      ? (parsed.gender as "male" | "female" | "androgynous")
      : undefined;
    const description = typeof parsed.description === "string" ? parsed.description : undefined;
    if (!gender && !description) {
      return undefined;
    }
    return { gender, description };
  } catch {
    return undefined;
  }
}

/**
 * Load a single pack directory into an `AgentTemplate`. Returns null if the
 * pack is missing required files or has a malformed `template.yaml`.
 */
async function loadPack(
  packDir: string,
  id: string,
  source: "bundled" | "user",
  opts: LoadOpts = {},
): Promise<AgentTemplate | null> {
  // template.yaml -- required
  let metaRaw: string;
  try {
    metaRaw = await fs.readFile(path.join(packDir, "template.yaml"), "utf-8");
  } catch {
    return null;
  }
  let meta: Record<string, unknown>;
  try {
    meta = parseYaml(metaRaw) as Record<string, unknown>;
    if (!meta || typeof meta !== "object") {
      return null;
    }
  } catch {
    return null;
  }

  // ROLE.md -- optional (some packs might not carry a role body)
  let body = "";
  try {
    body = (await fs.readFile(path.join(packDir, "ROLE.md"), "utf-8")).trim();
  } catch {
    // absent is fine
  }

  // skills.yaml -- optional
  let skills: AgentTemplate["skills"];
  try {
    const skillsRaw = await fs.readFile(path.join(packDir, "skills.yaml"), "utf-8");
    const parsed = parseYaml(skillsRaw) as Record<string, unknown> | undefined;
    if (parsed && typeof parsed === "object") {
      const forceLoaded = toStringArray(parsed.forceLoaded);
      const hinted = toStringArray(parsed.hinted);
      // For each referenced skill, try to read skills/<slug>/SKILL.md
      // and surface its frontmatter (name / description / emoji). The
      // UI renders skills as friendly cards using this meta.
      const meta: Record<string, { name?: string; description?: string; emoji?: string }> = {};
      for (const slug of [...forceLoaded, ...hinted]) {
        try {
          const skillMd = await fs.readFile(path.join(packDir, "skills", slug, "SKILL.md"), "utf-8");
          const { meta: fm } = parseFrontmatter(skillMd);
          const name = typeof fm.name === "string" ? fm.name : undefined;
          const description = typeof fm.description === "string" ? fm.description : undefined;
          // v1 skills stash emoji inside the `metadata:` block; v2 use top-level `emoji`.
          // The match below is key-agnostic on purpose: it reads the emoji
          // whatever the block key (canon/frontmatter-metadata-key.ts).
          let emoji: string | undefined = typeof fm.emoji === "string" ? fm.emoji : undefined;
          if (!emoji && typeof fm.metadata === "string") {
            const m = /"emoji"\s*:\s*"([^"]+)"/.exec(fm.metadata);
            if (m) {
              emoji = m[1];
            }
          }
          if (name || description || emoji) {
            meta[slug] = { name, description, emoji };
          }
        } catch {
          // skill file missing or unreadable — skip
        }
      }
      skills = { forceLoaded, hinted, meta };
    }
  } catch {
    // absent is fine
  }

  // tools.yaml -- optional. Leave unparsed so tool-author can review each
  // definition during the forge conversation.
  let tools: unknown[] | undefined;
  try {
    const toolsRaw = await fs.readFile(path.join(packDir, "tools.yaml"), "utf-8");
    const parsed = parseYaml(toolsRaw);
    if (Array.isArray(parsed)) {
      tools = parsed;
    } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown[] }).tools)) {
      tools = (parsed as { tools: unknown[] }).tools;
    }
  } catch {
    // absent is fine
  }

  // KNOWLEDGE/ -- optional directory. In lite mode read only the paths (the
  // lite shape keeps `knowledgePaths`, not content); otherwise read the full
  // UTF-8 corpus (written into the new agent's workspace at commit time).
  const knowledgeDir = path.join(packDir, "KNOWLEDGE");
  const knowledgeFiles = opts.lite
    ? (await walkFilePaths(knowledgeDir)).map((p) => ({ path: `KNOWLEDGE/${p}`, content: "" }))
    : (await walkTextFiles(knowledgeDir)).map((f) => ({ path: `KNOWLEDGE/${f.path}`, content: f.content }));

  // avatar.{webp,png,jpg} -- optional. avatar.json sidecar (gender/description)
  // too. Both skipped in lite mode -- the lite shape carries no avatar, and
  // base64-encoding every user pack's image on each search is pure waste.
  const avatarDataUrl = opts.lite ? undefined : await loadPackAvatar(packDir);
  const avatarMeta = opts.lite ? undefined : await loadPackAvatarMeta(packDir);

  // Decompose ROLE.md into `#` sections so the Forge card can render
  // each block separately.
  const { sections: roleSections, order: sectionOrder } = parseRoleSections(body);

  const sandboxFlag = meta.sandbox === true || meta.sandbox === "true";
  const category = textFromUnknown(meta.category ?? (sandboxFlag ? "customer-facing" : "general"));
  const credit = meta.credit
    ? typeof meta.credit === "object" && meta.credit !== null
      ? ((meta.credit as { author?: string }).author ?? "")
      : textFromUnknown(meta.credit)
    : undefined;
  const creditObj =
    meta.credit && typeof meta.credit === "object" && meta.credit !== null
      ? (meta.credit as { sourceUrl?: string; source_url?: string; sourceProject?: string; source_project?: string })
      : undefined;

  // Packs prefer an explicit `title` (structural role label). Fall back
  // to `name` if a pack only has the old-style single field. The friendly
  // `name` in a pack is the suggested personal label (e.g. "Jake") --
  // operators can override it in the Forge.
  const title = textFromUnknown(meta.title ?? meta.name ?? id);
  return {
    id,
    name: textFromUnknown(meta.name ?? ""),
    title,
    domain: textFromUnknown(meta.domain ?? (sandboxFlag ? "support" : "general")),
    description: textFromUnknown(meta.description ?? ""),
    capabilities: toStringArray(meta.capabilities),
    strengths: textFromUnknown(meta.strengths ?? meta.description ?? ""),
    antiPatterns: toStringArray(meta.antiPatterns ?? meta.anti_patterns),
    emoji: textFromUnknown(meta.emoji ?? ""),
    category,
    source,
    format: "pack",
    body,
    sourceUrl:
      creditObj?.sourceUrl ?? creditObj?.source_url ?? (meta.source_url ? textFromUnknown(meta.source_url) : undefined),
    sourceProject:
      creditObj?.sourceProject ??
      creditObj?.source_project ??
      (meta.source_project ? textFromUnknown(meta.source_project) : undefined),
    credit,
    searchKeywords: (() => {
      const kw = toStringArray(meta.searchKeywords ?? meta.search_keywords);
      return kw.length > 0 ? kw : undefined;
    })(),
    sandbox: sandboxFlag,
    channel: meta.channel ? textFromUnknown(meta.channel) : undefined,
    owner: meta.owner ? textFromUnknown(meta.owner) : undefined,
    skills,
    tools,
    knowledge: knowledgeFiles.length > 0 ? knowledgeFiles : undefined,
    avatarDataUrl,
    avatarGender: avatarMeta?.gender,
    avatarDescription: avatarMeta?.description,
    roleSections: Object.keys(roleSections).length > 0 ? roleSections : undefined,
    sectionOrder: sectionOrder.length > 0 ? sectionOrder : undefined,
  };
}

/**
 * Scan `<dir>/packs/<slug>/template.yaml` for all pack templates in a given
 * bundled or user directory.
 */
async function loadPacksFromDir(
  baseDir: string,
  source: "bundled" | "user",
  opts: LoadOpts = {},
): Promise<AgentTemplate[]> {
  const packsRoot = path.join(baseDir, "packs");
  let entries: { name: string; isDirectory: () => boolean }[];
  try {
    entries = await fs.readdir(packsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: AgentTemplate[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) {
      continue;
    }
    if (e.name.startsWith(".")) {
      continue;
    }
    const pack = await loadPack(path.join(packsRoot, e.name), e.name, source, opts);
    if (pack) {
      out.push(pack);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The loaded gallery, held on the process rather than in module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-templates`,
 * which the plugin loader evaluates in its own graph. Two module scopes would
 * hold two copies of the whole gallery resident -- ~80 packs with inlined
 * avatar data URLs and knowledge-file contents, the largest thing this module
 * keeps -- and a `forceReload` in one graph would leave the other serving the
 * old list: the Forge writes a user template, and the other graph goes on
 * showing a gallery without it.
 */
type TemplateCacheState = {
  templates: AgentTemplate[] | null;
  summaries: AgentTemplateSummary[] | null;
  lite: { path: string; mtimeMs: number; entries: ForgeTemplateLite[] } | null;
};

const cache = resolveGlobalSingleton<TemplateCacheState>(
  Symbol.for("player-one.agents.template-registry.cache"),
  () => ({
    templates: null,
    summaries: null,
    lite: null,
  }),
);

/** Path to the pre-built bundled-gallery index. Produced at build time by
 * `runtime/scripts/build-gallery-index.mjs` (a gateway build step since chunk 23). Lives next to the bundled
 *  templates so it ships inside the plugin zip. */
function galleryIndexPath(): string {
  return path.join(bundledTemplatesDir(), "packs", "_gallery-index.json");
}

/**
 * List summaries for the gallery. Bundled templates come from the pre-built
 * `gallery-index.json` (single file read, zero directory walks). User
 * templates still scan `~/.1p/agent-templates/` at runtime because
 * operators can add/edit them between plugin restarts.
 *
 * If the pre-built index is missing (dev setups that haven't run
 * `npm run build:index` yet), we fall back to the slow full loader so
 * nothing breaks -- just logs a warning.
 */
export async function listSummaries(forceReload = false): Promise<AgentTemplateSummary[]> {
  if (cache.summaries && !forceReload) {
    return cache.summaries;
  }

  let bundled: AgentTemplateSummary[];
  try {
    const raw = await fs.readFile(galleryIndexPath(), "utf8");
    bundled = JSON.parse(raw) as AgentTemplateSummary[];
  } catch {
    // Fall back to the full loader. Slow, but keeps dev environments working
    // before the first `build:index` run.
    console.warn("[template-registry] gallery-index.json missing, falling back to runtime scan");
    const all = await loadTemplates(forceReload);
    cache.summaries = all.map(templateToSummary);
    return cache.summaries;
  }

  // User templates are rare and small; scan live so operator edits show up
  // without a plugin restart. We still go through loadTemplates-for-user-only
  // because the scan needs to parse YAML + ROLE.md to build searchText.
  const [userSimple, userPacks] = await Promise.all([
    loadTemplatesFromDir(userTemplatesDir(), "user"),
    loadPacksFromDir(userTemplatesDir(), "user"),
  ]);
  const userSummaries = [...userSimple, ...userPacks].map(templateToSummary);

  // User templates win on id collision (they override bundled).
  const byId = new Map<string, AgentTemplateSummary>();
  for (const s of bundled) {
    byId.set(s.id, s);
  }
  for (const s of userSummaries) {
    byId.set(s.id, s);
  }

  cache.summaries = [...byId.values()].toSorted((a, b) => {
    const catCmp = a.category.localeCompare(b.category);
    if (catCmp !== 0) {
      return catCmp;
    }
    return a.name.localeCompare(b.name);
  });
  return cache.summaries;
}

export async function loadTemplates(forceReload = false): Promise<AgentTemplate[]> {
  if (cache.templates && !forceReload) {
    return cache.templates;
  }

  // Scan all four sources in parallel. Precedence (later wins on id clash):
  //   1. bundled simple   (lowest)
  //   2. bundled pack     (packs beat simple of the same id)
  //   3. user simple      (user overrides bundled)
  //   4. user pack        (highest)
  const [bundledSimple, bundledPacks, userSimple, userPacks] = await Promise.all([
    loadTemplatesFromDir(bundledTemplatesDir(), "bundled"),
    loadPacksFromDir(bundledTemplatesDir(), "bundled"),
    loadTemplatesFromDir(userTemplatesDir(), "user"),
    loadPacksFromDir(userTemplatesDir(), "user"),
  ]);

  const byId = new Map<string, AgentTemplate>();
  for (const t of bundledSimple) {
    byId.set(t.id, t);
  }
  for (const t of bundledPacks) {
    byId.set(t.id, t);
  }
  for (const t of userSimple) {
    byId.set(t.id, t);
  }
  for (const t of userPacks) {
    byId.set(t.id, t);
  }

  cache.templates = [...byId.values()].toSorted((a, b) => {
    const catCmp = a.category.localeCompare(b.category);
    if (catCmp !== 0) {
      return catCmp;
    }
    return a.name.localeCompare(b.name);
  });

  return cache.templates;
}

/**
 * One template by id, or null.
 *
 * GATED BY THE GALLERY. `listSummaries()` is the gallery: bundled entries come
 * from the pre-built index, user entries from a live scan, and a missing index
 * falls back to a full scan. This asks it first and only then reads the full
 * record, so `get` can never answer what `list` does not.
 *
 * The alternative -- resolving straight off disk -- is what shipped, and a
 * deploy copies `templates/` without pruning, so nine packs culled from the
 * gallery in 2d21a3983 were still on tenant disks and still gettable. The
 * gallery showed 77; `agent.templates.get("ecommerce-operator")` answered, and
 * so did `agent.createFromTemplate`. Found live by verify-27.
 *
 * The gate is deliberately the LIST FUNCTION and not a second reading of the
 * index: whatever policy the gallery grows -- an override, a fallback, a filter
 * -- `get` inherits it by construction rather than by a parallel copy that can
 * drift the way this one did.
 */
export async function getTemplate(id: string): Promise<AgentTemplate | null> {
  const wanted = id.trim();
  if (!wanted) {
    return null;
  }
  const gallery = await listSummaries();
  if (!gallery.some((summary) => summary.id === wanted)) {
    return null;
  }
  const all = await loadTemplates();
  return all.find((t) => t.id === wanted) ?? null;
}

/** Drop the loaded gallery. Needed because the caches are on the process, so
 *  `vi.resetModules()` hands a re-evaluated module the same record back. Off
 *  the seam: nothing outside the runtime may clear a running instance's
 *  gallery. */
export function resetTemplateRegistryCacheForTests(): void {
  cache.templates = null;
  cache.summaries = null;
  cache.lite = null;
}

/**
 * Parse a pack directory (template.yaml + ROLE.md + skills.yaml + skills/) into
 * an `AgentTemplate`, WITHOUT going through the registry. The SYNTHESISE journey
 * uses this to fill an `AgentSpec` from a freshly synthesised pack dir exactly as
 * PICK fills it from a bundled template -- same fields, same mapping. Returns
 * null if the dir is missing template.yaml or is malformed.
 */
export async function loadPackFromDir(packDir: string, id?: string): Promise<AgentTemplate | null> {
  const slug = (id ?? path.basename(packDir)).trim() || "synthesised-pack";
  return loadPack(packDir, slug, "user");
}

/** Max length of the per-template search haystack. Bundled avatars already
 *  dominate the gallery index, so a few KB of text per template is cheap, but
 *  cap it so a pathologically large knowledge blob can't bloat the payload. */
const SEARCH_TEXT_MAX = 4000;

/** Build the lowercased content haystack for gallery search. High-signal short
 *  fields go first so, if the cap truncates, the meaningful terms survive. */
function buildTemplateSearchText(t: AgentTemplate): string {
  const parts: string[] = [
    t.name,
    t.title,
    t.domain,
    t.category,
    ...(t.searchKeywords ?? []),
    t.description,
    t.strengths ?? "",
    ...(t.capabilities ?? []),
    ...(t.antiPatterns ?? []),
    ...(t.skills?.forceLoaded ?? []),
    ...(t.skills?.hinted ?? []),
  ];
  const meta = t.skills?.meta;
  if (meta) {
    for (const m of Object.values(meta)) {
      if (m?.name) {
        parts.push(m.name);
      }
      if (m?.description) {
        parts.push(m.description);
      }
    }
  }
  if (t.knowledge) {
    for (const k of t.knowledge) {
      parts.push(k.path.replace(/^KNOWLEDGE\//, ""));
      if (k.content) {
        parts.push(
          truncateForModel(k.content, 400, {
            what: "knowledge file",
            howToGetTheRest: `\`workspace_read_file\` on \`${k.path}\` returns the whole file.`,
          }),
        );
      }
    }
  }
  // Bulk role/body text last -- lower priority under the length cap.
  if (t.roleSections) {
    parts.push(...Object.values(t.roleSections));
  } else if (t.body) {
    parts.push(t.body);
  }

  const text = parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim().toLowerCase();
  return text.length > SEARCH_TEXT_MAX ? text.slice(0, SEARCH_TEXT_MAX) : text;
}

export function templateToSummary(t: AgentTemplate): AgentTemplateSummary {
  return {
    id: t.id,
    name: t.name,
    title: t.title,
    domain: t.domain,
    description: t.description,
    emoji: t.emoji,
    category: t.category,
    source: t.source,
    format: t.format,
    sandbox: t.sandbox,
    sourceUrl: t.sourceUrl,
    sourceProject: t.sourceProject,
    credit: t.credit,
    avatarDataUrl: t.avatarDataUrl,
    searchText: buildTemplateSearchText(t),
    // Rich text fields for the forge_templates search provider (scoring +
    // full-section rendering without the avatar-heavy full template load).
    strengths: t.strengths || undefined,
    capabilities: t.capabilities?.length ? t.capabilities : undefined,
    antiPatterns: t.antiPatterns?.length ? t.antiPatterns : undefined,
    channel: t.channel,
    skills: t.skills,
    knowledgePaths: t.knowledge?.length ? t.knowledge.map((k) => k.path) : undefined,
    searchKeywords: t.searchKeywords?.length ? t.searchKeywords : undefined,
  };
}

// ---------------------------------------------------------------------------
// Lite template access (avatar-free) -- the forge_templates search path
// ---------------------------------------------------------------------------

/** Project a summary (gallery-index entry) down to the lite shape. Field
 *  references are copied; the heavy `avatarDataUrl` / `searchText` strings
 *  are never touched, so the parsed index array can be GC'd right away. */
function summaryToLite(s: AgentTemplateSummary): ForgeTemplateLite {
  return {
    id: s.id,
    name: s.name,
    title: s.title,
    domain: s.domain,
    description: s.description,
    emoji: s.emoji,
    category: s.category,
    source: s.source,
    strengths: s.strengths,
    capabilities: s.capabilities,
    antiPatterns: s.antiPatterns,
    sandbox: s.sandbox,
    channel: s.channel,
    skills: s.skills,
    knowledgePaths: s.knowledgePaths,
    searchKeywords: s.searchKeywords,
  };
}

function templateToLite(t: AgentTemplate): ForgeTemplateLite {
  return {
    id: t.id,
    name: t.name,
    title: t.title,
    domain: t.domain,
    description: t.description,
    emoji: t.emoji,
    category: t.category,
    source: t.source,
    strengths: t.strengths || undefined,
    capabilities: t.capabilities?.length ? t.capabilities : undefined,
    antiPatterns: t.antiPatterns?.length ? t.antiPatterns : undefined,
    sandbox: t.sandbox,
    channel: t.channel,
    skills: t.skills,
    knowledgePaths: t.knowledge?.length ? t.knowledge.map((k) => k.path) : undefined,
    searchKeywords: t.searchKeywords?.length ? t.searchKeywords : undefined,
  };
}

/* The lite projection lives in the same process-wide record: keyed on the
 * gallery index file's path + mtime, ~150KB of text for ~80 templates. */

/**
 * List all templates in the lite (avatar-free) shape.
 *
 * Bundled entries come from the pre-built `_gallery-index.json`: stat the
 * file, reuse the cached projection while the mtime matches, otherwise
 * parse + project + drop the parsed array (the ~28KB-per-pack avatar
 * strings never survive the call). User templates are scanned live each
 * call (rare, small -- operator edits show up without a restart) via the
 * `lite` loader path, which skips avatar base64 and KNOWLEDGE-content reads
 * (only paths survive into the lite shape). User templates win on id
 * collision. Deliberately does NOT ride `loadTemplates()` / `listSummaries()`,
 * so template search never pins the avatar-heavy `cache.templates` /
 * `cache.summaries` arrays resident.
 *
 * Fallbacks:
 *  - Index genuinely absent (dev setup before the first `npm run build:index`):
 *    fall back to the full loader once, with a warning.
 *  - Index present but this read got a torn/corrupt file (a concurrent
 *    non-atomic rewrite): serve the last good projection if we have one, else
 *    skip bundled this call. We do NOT fall back to `loadTemplates()` here --
 *    that would pin the avatar-heavy cache for the process lifetime over a
 *    transient blip, defeating the whole point. Self-heals on the next call.
 */
export async function listTemplatesLite(): Promise<ForgeTemplateLite[]> {
  let bundled: ForgeTemplateLite[];
  const indexPath = galleryIndexPath();
  let stat: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    stat = await fs.stat(indexPath);
  } catch {
    stat = null;
  }
  if (stat) {
    if (cache.lite && cache.lite.path === indexPath && cache.lite.mtimeMs === stat.mtimeMs) {
      bundled = cache.lite.entries;
    } else {
      try {
        const raw = await fs.readFile(indexPath, "utf8");
        const parsed = JSON.parse(raw) as AgentTemplateSummary[];
        bundled = parsed.map(summaryToLite);
        cache.lite = { path: indexPath, mtimeMs: stat.mtimeMs, entries: bundled };
      } catch (err) {
        // Index exists but is unreadable/corrupt this call (likely a torn read
        // mid-rewrite). Serve last-good if any; never warm the heavy cache.
        console.warn(
          `[template-registry] gallery-index.json unreadable this call: ${err instanceof Error ? err.message : String(err)}`,
        );
        bundled = cache.lite?.entries ?? [];
      }
    }
  } else {
    // Index genuinely absent (dev before first build:index). No lite source
    // exists, so fall back to the full loader once.
    console.warn("[template-registry] gallery-index.json missing, lite list falling back to full loader");
    const all = await loadTemplates();
    bundled = all.filter((t) => t.source === "bundled").map(templateToLite);
  }

  // Lite user scan: skip avatar base64 + KNOWLEDGE content reads (only paths
  // are needed by the lite shape). Keeps template search cheap on instances
  // with several user packs -- it runs on every keyword context_search.
  const [userSimple, userPacks] = await Promise.all([
    loadTemplatesFromDir(userTemplatesDir(), "user", { lite: true }),
    loadPacksFromDir(userTemplatesDir(), "user", { lite: true }),
  ]);

  const byId = new Map<string, ForgeTemplateLite>();
  for (const t of bundled) {
    byId.set(t.id, t);
  }
  for (const t of [...userSimple, ...userPacks]) {
    byId.set(t.id, templateToLite(t));
  }

  return [...byId.values()].toSorted((a, b) => {
    const catCmp = a.category.localeCompare(b.category);
    if (catCmp !== 0) {
      return catCmp;
    }
    return a.name.localeCompare(b.name);
  });
}

/**
 * Save a user template to ~/.1p/agent-templates/.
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

  await fs.writeFile(path.join(dir, `${id}.md`), frontmatter + "\n" + body + "\n", "utf-8");

  // Invalidate caches (summaries too -- gallery tiles would go stale after
  // an in-process template save otherwise; lite entries rescan the user dir
  // every call so only the full/summary caches need nulling).
  cache.templates = null;
  cache.summaries = null;
}
