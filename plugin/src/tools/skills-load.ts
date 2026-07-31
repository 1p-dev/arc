/**
 * skills_load -- load one or more skills by exact name.
 *
 * Resolution order (see ../skill-resolution.ts):
 *   1. Active-project skill (searchable or routed)
 *   2. Workspace-local SKILL.md (agent workspace, depth 1-2)
 *   3. Role-scoped skill
 *   4. Instance custom skill
 *   5. Global synced skill
 *   6. Child skill
 *
 * Each hit returns the raw SKILL.md with a one-line source header. Skill
 * notes (accumulated lessons) are then appended from the applicable project,
 * agent-workspace or shared notes home (see ../skill-notes.ts). Project-owned
 * bodies use only their bundled project notes; lower scopes retain the existing
 * workspace and shared note behaviour.
 * Jailed (sandboxed) agents get only their own workspace notes -- shared
 * notes never enter jailed contexts.
 *
 * When multiple skills are requested, every hit is concatenated into a
 * single result (each block separated by `---`) and every miss is rolled
 * into a single trailing suggestions block.
 *
 * On a single miss with no other hits: returns fuzzy-search suggestions
 * so the agent can retry with one of the exact names.
 *
 * Pass `persistent: true` to also pin every successfully-loaded skill into
 * the session's force-loaded set -- the SKILL.md content is rebuilt into the
 * system prompt on every future turn (survives compaction). This subsumes
 * the old `skills_promote` tool. Default false: one-shot inline (content
 * lives in this turn's tool result and may be compacted away).
 */

import { searchSkills, type SearchableSkill } from "../skills-sync.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { resolveEffectiveHintedSkills } from "../prompt-config.js";
import {
  resolveActiveProjectId,
  resolveSkillWithContext,
  resolveWorkspaceSkill,
  type ResolvedSkill,
} from "../skill-resolution.js";
import { readProjectSkillsConfig } from "../projects.js";
import { readSkillNoteSources, type SkillNoteSources } from "../skill-notes.js";
import { loadSkill } from "../skills-visibility.js";
import { formatResolvedSkillSource } from "../skill-output.js";

/**
 * Soft output budget for skills_load. Kept under the gateway's
 * TOOL_RESULT_MAX_CHARS (100_000 in
 * easyclaw/src/agents/pi-embedded-subscribe.tools.ts), which otherwise
 * blunt-truncates the tail of any oversized tool result with a generic
 * "…(truncated)…" marker — slicing the last skill mid-content with no signal
 * about which skill was cut. Now that there is no per-call skill count cap, a
 * single multi-skill load can hit that limit, so we stay under it and omit
 * whole skills with a named, actionable warning instead. If that gateway
 * constant changes, update this to match.
 */
const MAX_OUTPUT_CHARS = 92_000;

function formatHit(name: string, hit: ResolvedSkill, content: string, notes: SkillNoteSources | null): string {
  const head = `# Skill: ${name}\n${formatResolvedSkillSource(hit)}\n\n${content}`;
  const sections: string[] = [];
  if (notes?.project) sections.push(`## Skill notes from project\n\n${notes.project.trim()}\n`);
  if (notes?.user) sections.push(`## Skill notes from user's folder\n\n${notes.user.trim()}\n`);
  if (notes?.shared) sections.push(`## Skill notes from shared folder\n\n${notes.shared.trim()}\n`);
  if (sections.length === 0) return head;
  const sep = content.endsWith("\n") ? "" : "\n";
  const upkeep = `_Remove stale or duplicated notes: save_memory({ skill: "${name}", notes: "<text to keep>" })._\n`;
  return `${head}${sep}\n${upkeep}\n${sections.join("\n")}`;
}

function formatPreview(name: string, hit: ResolvedSkill, content: string): string {
  // Frontmatter (everything up to and including the closing `---`) + first ~10 body lines.
  const lines = content.split("\n");
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") { bodyStart = i + 1; break; }
    }
  }
  const frontmatter = lines.slice(0, bodyStart).join("\n");
  const bodyLines = lines.slice(bodyStart).filter((l, i, arr) => l.trim() !== "" || (i > 0 && arr[i-1].trim() !== ""));
  const previewBody = bodyLines.slice(0, 12).join("\n");
  const truncatedMarker = bodyLines.length > 12 ? `\n\n_… preview truncated (${bodyLines.length - 12} more body lines; call skills_load without preview to see full). Skill is ${content.length.toLocaleString()} chars._` : "";
  return `# Skill: ${name} (preview)\n${formatResolvedSkillSource(hit)}\n\n${frontmatter}\n\n${previewBody}${truncatedMarker}`;
}

function collectNames(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(params.skills)) {
    for (const n of params.skills) push(n);
  } else if (typeof params.skills === "string") {
    // tolerate `skills` passed as a string
    push(params.skills);
  }
  if (Array.isArray(params.skill)) {
    for (const n of params.skill) push(n);
  } else {
    push(params.skill);
  }
  return out;
}

function formatSuggestions(name: string, suggestions: SearchableSkill[]): string {
  if (suggestions.length === 0) {
    return [
      `## No skill matched "${name}"`,
      "",
      "No close matches. Try:",
      "- `skills_search` with a capability description (e.g. \"send email\", \"design a form\")",
      "- `skills_refresh` if you recently installed a skill",
      "- the `skill-catalogue` skill for discovery guidance",
    ].join("\n");
  }
  const lines = suggestions.map((s) => {
    const src = s.isProjectLocal
      ? "project"
      : s.isWorkspaceLocal
        ? "workspace"
        : s.tier === "deferred"
          ? "global/deferred"
          : "global";
    const desc = s.description ? ` — ${s.description}` : "";
    const location = s.isProjectLocal
      ? `Project ${s.projectId ?? "current"} · ${s.projectLibrary ?? "skills"}`
      : `\`${s.path}\``;
    return `- **${s.name}** [${src}]${desc}\n  ${location}`;
  });
  return [
    `## No skill matched "${name}"`,
    "",
    "Closest matches — retry with one of these exact names:",
    "",
    ...lines,
  ].join("\n");
}

export function createSkillsLoadTool(
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
  opts?: { sandbox?: boolean },
) {
  const sandbox = opts?.sandbox === true;
  const agentRole = agentId ? resolveAgentSkillRole(agentId) ?? undefined : undefined;
  // Jailed agents resolve ONLY their own workspace skills; suggestions on a miss
  // are likewise limited to workspace-local skills (never the global catalogue).
  const resolveOne = (name: string, sessionKey: string) => sandbox
    ? resolveWorkspaceSkill(name, workspaceDir)
    : resolveSkillWithContext(name, { sessionKey, workspaceDir, agentId });
  const suggest = async (
    name: string,
    limit: number,
    sessionKey: string,
  ): Promise<SearchableSkill[]> => {
    const hinted = agentId
      ? await resolveEffectiveHintedSkills(agentId, workspaceDir)
      : undefined;
    const resolutionContext = { sessionKey, workspaceDir, agentId, sandbox };
    const projectId = resolveActiveProjectId(resolutionContext);
    if (projectId) {
      const projectConfig = await readProjectSkillsConfig(projectId).catch(() => null);
      for (const skillName of projectConfig?.hinted ?? []) hinted?.add(skillName);
    }
    const results = await searchSkills(
      name,
      limit,
      workspaceDir,
      agentRole,
      hinted,
      resolutionContext,
    );
    return sandbox ? results.filter((s) => s.isWorkspaceLocal === true) : results;
  };
  return {
    name: sandbox ? "sandbox_skills_load" : "skills_load",
    label: sandbox ? "Load Workspace Skill" : "Load Skill",
    description: sandbox
      ? "Load one or more of YOUR OWN workspace skills by exact name. Only skills in your workspace are available to you. Returns each skill's SKILL.md plus its NOTES.md in one merged result.\n\n" +
        "Pass `preview: true` for a cheap scan (frontmatter + first ~10 body lines). Pass `persistent: true` to keep a skill loaded for the rest of this session. Misses fall back to your workspace skills that came closest."
      : "Load one or more skills by exact name. Returns each skill's SKILL.md plus its NOTES.md in one merged result.\n\n" +
      "Pass `preview: true` to get only the frontmatter + first ~10 body lines of each skill — cheap scan to decide whether to load the full skill. Use this when you're not sure a skill is the right one.\n\n" +
      "Pass `persistent: true` to pin each loaded skill into the session's force-loaded set (rebuilt into the system prompt every turn, survives compaction).\n\n" +
      "Active-project skills take precedence over workspace, role, shared and bundled skills. Misses fall back to fuzzy-match suggestions.",
    parameters: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description: "Exact name of a single skill to load. For multiple, prefer `skills`.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Array of exact skill names to load in one call. Duplicate names are de-duplicated.",
        },
        preview: {
          type: "boolean",
          description: "When true, return only frontmatter + first ~10 body lines per skill. Cheap scan before committing to a full load.",
        },
        persistent: {
          type: "boolean",
          description: "When true, pins every loaded skill into the system prompt for the rest of this session. Ignored when preview:true.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const sessionKey = ctx?.sessionKey || registrationSessionKey || "";
      const preview = params.preview === true;
      const persistent = params.persistent === true && !preview;
      const names = collectNames(params);
      if (names.length === 0) {
        return "skills_load: error | provide `skill` (string) or `skills` (non-empty array of strings)";
      }

      const resolved = await Promise.all(
        names.map(async (name) => {
          const hit = await resolveOne(name, sessionKey);
          if (!hit) return { name, hit: null as null };
          // Notes attach by skill NAME from the two notes homes, regardless of
          // which directory the SKILL.md resolved from. Jailed agents get only
          // their own workspace notes.
          const notes = await readSkillNoteSources(name, {
            workspaceDir,
            workspaceSkillDir: hit.source === "workspace" ? hit.dir : undefined,
            projectSkillDir: hit.projectId ? hit.dir : undefined,
            includeShared: !sandbox,
          });
          return { name, hit, notes };
        }),
      );

      const hits = resolved.filter((r): r is { name: string; hit: NonNullable<typeof r.hit>; notes: SkillNoteSources } => r.hit !== null);
      const misses = resolved.filter((r) => r.hit === null).map((r) => r.name);

      // Persistent mode: pin every successful hit into SessionEntry.loadedSkills
      // so SKILL.md content is rebuilt into the system prompt on every future
      // turn (subsumes the old skills_promote tool). Skipped silently if no
      // sessionKey / agentId -- one-shot still works.
      const persistedNames: string[] = [];
      if (persistent && sessionKey && agentId) {
        for (const h of hits) {
          await loadSkill(agentId, sessionKey, h.name);
          persistedNames.push(h.name);
        }
      }
      const persistFooter = persistedNames.length > 0
        ? `\n\n---\n\n_Pinned for the rest of this session (${persistedNames.length} skill${persistedNames.length === 1 ? "" : "s"}): ${persistedNames.join(", ")}. Content rebuilt into the system prompt on every future turn._`
        : "";

      // Single-skill backward-compatible shape: when caller asked for exactly
      // one name, return exactly what the old tool returned (no header, no
      // separator) -- agents that depended on the old format keep working.
      if (names.length === 1) {
        const only = resolved[0];
        if (only.hit) {
          const body = preview
            ? formatPreview(only.name, only.hit, only.hit.content)
            : formatHit(only.name, only.hit, only.hit.content, only.notes ?? null);
          // A single skill can itself exceed the gateway tool-result limit. Warn
          // at the top (survives the gateway's tail-truncation) so the agent
          // knows the content below is cut rather than acting on a partial skill.
          const overBy = body.length - MAX_OUTPUT_CHARS;
          const warn = overBy > 0
            ? `> ⚠️ This skill is ${body.length.toLocaleString()} chars and exceeds the tool-result limit — the end (~${overBy.toLocaleString()} chars) will be truncated by the gateway. Use \`preview: true\` to scan it; if you need the full body, the skill is too large and should be split into smaller skills.\n\n`
            : "";
          return warn + body + persistFooter;
        }
        const suggestions = await suggest(only.name, 8, sessionKey);
        // Single-miss legacy heading uses `#`, not `##`.
        const body = formatSuggestions(only.name, suggestions).replace(/^## /, "# ");
        return body;
      }

      const sections: string[] = [];
      const omitted: string[] = [];
      if (hits.length > 0) {
        const modeTag = preview ? " (preview)" : "";
        // Budget-aware assembly. With no per-call skill cap, a multi-skill load
        // can exceed the gateway's blunt tool-result truncation, which would
        // slice the final skill mid-content. Include whole skills until the
        // budget is reached, then omit the rest with a named warning.
        let used = 3_000 + persistFooter.length + misses.length * 700; // headroom: summary, warning, separators, miss blocks
        const delivered: string[] = [];
        const deliveredNames: string[] = [];
        for (const h of hits) {
          const body = preview
            ? formatPreview(h.name, h.hit, h.hit.content)
            : formatHit(h.name, h.hit, h.hit.content, h.notes ?? null);
          // Always deliver at least one skill; omit any further skill that would bust the budget.
          if (delivered.length > 0 && used + body.length > MAX_OUTPUT_CHARS) {
            omitted.push(h.name);
            continue;
          }
          used += body.length + 8; // ~ "\n\n---\n\n" separator
          delivered.push(body);
          deliveredNames.push(h.name);
        }

        // Warning first so it survives the gateway's tail-truncation of an oversized result.
        if (omitted.length > 0) {
          sections.push(
            `> ⚠️ Result too large — omitted ${omitted.length} skill(s) to stay under the tool-result limit: ${omitted.join(", ")}. Load them in a separate \`skills_load\` call (use \`preview: true\` to scan first).`,
          );
        }

        const suffix = [
          misses.length ? `missed: ${misses.join(", ")}` : "",
          omitted.length ? `omitted, too large: ${omitted.join(", ")}` : "",
        ].filter(Boolean).join("; ");
        const summary = deliveredNames.length === names.length
          ? `Loaded ${deliveredNames.length} skill(s)${modeTag}: ${deliveredNames.join(", ")}`
          : `Loaded ${deliveredNames.length}/${names.length} skill(s)${modeTag}: ${deliveredNames.join(", ")}${suffix ? ` (${suffix})` : ""}`;
        sections.push(`> ${summary}`);
        sections.push(...delivered);
      }

      if (misses.length > 0) {
        const missBlocks = await Promise.all(
          misses.map(async (name) => formatSuggestions(name, await suggest(name, 6, sessionKey))),
        );
        if (hits.length === 0) {
          // All misses -- lead with a top-level heading so agents notice.
          sections.push(`# No skills matched: ${misses.join(", ")}`, ...missBlocks);
        } else {
          sections.push(...missBlocks);
        }
      }

      return sections.join("\n\n---\n\n") + persistFooter;
    },
  };
}
