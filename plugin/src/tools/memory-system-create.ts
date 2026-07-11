/**
 * memory_system_create — create a new memory system end-to-end.
 *
 * Writes the two-zone folder shape + the four contract files at
 * <workspace_path>/memories/<slug>/, then registers the system in the
 * SQLite memory_systems table. Used by the `memory-system` create skill
 * once the agent has the operator's plain-English description.
 *
 * Placement: with no explicit workspace_path, new systems land in the shared,
 * pinned "Memory systems" workspace (not under the creating agent). Legacy
 * systems keep their existing homes — the registry is path-based, so old and
 * new coexist and no migration is required.
 *
 * The agent decides shape (folders, categories, write protocol) from the
 * operator's words. This tool is the commit step — file IO + registration
 * in one call, with idempotency.
 *
 * Every create auto-attaches a Fold project and then EXPLICITLY verifies the
 * intended searchers (owners + named s:true agents) actually land in
 * context_search fan-out, reporting `search_context` in the result. A memory
 * system without Fold is invisible to context_search — the result WARNS
 * loudly rather than letting a dead memory pass silently.
 */

import * as fs from "fs/promises";
import { existsSync } from "fs";
import * as path from "path";
import {
  registerMemorySystem,
  getMemorySystem,
  contractFilesPresent,
  parseAccessJson,
  writeSettings,
  applySettingsToRow,
  DEFAULT_SETTINGS,
  DEFAULT_ZONES,
  type AccessJson,
  type MemorySystemSettings,
} from "../memory-systems.js";
import { emitMemorySystemsUpdated } from "../events/publishers.js";
import { ensureMemorySystemsWorkspace, getAgentWorkspacePathSync } from "./workspace-manager.js";
import { setEntityProjects } from "../projects.js";
import { resolveCreationProjectIds } from "./project-context.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  const parts: string[] = [`[memory-systems] ${event}`];
  for (const [k, v] of Object.entries(fields)) parts.push(`${k}=${typeof v === "object" ? JSON.stringify(v) : v}`);
  console.log(parts.join(" "));
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Guarantee the README leads with `# <title>` (the display-title source of
 * truth for titleFromReadme). Preserves any YAML frontmatter, then replaces the
 * body's first heading (at any level) with the title `# ` heading, or prepends
 * one if the body has no leading heading. This is why the create tool can never
 * mint a memory whose name derives from a stray `## Summary` section.
 */
function withTitleHeading(readme: string, title: string): string {
  const fmMatch = /^(---\n[\s\S]*?\n---\n?)/.exec(readme);
  const fm = fmMatch ? fmMatch[1] : "";
  let body = readme.slice(fm.length).replace(/^\n+/, "");
  const lines = body.split("\n");
  if (lines.length > 0 && /^#{1,6}\s+/.test(lines[0])) {
    lines[0] = `# ${title}`;
    body = lines.join("\n");
  } else {
    body = `# ${title}\n\n${body}`;
  }
  return fm + body;
}

export function createMemorySystemCreateTool(workspaceDir?: string, sessionKey?: string) {
  return {
    name: "memory_system_create",
    label: "Create Memory System",
    description:
      "Commit a new memory system the operator has just agreed to. Writes README.md / READ.md / WRITE.md at the system root and system/access.json under the operator-config zone, then scaffolds memory/inbox/, memory/concepts/<cats>/, memory/library/ under the Fold-indexed zone. Registers the system so the Memories page and save_memory router pick it up. Call this AFTER you've agreed the shape with the operator in plain English; do not call it speculatively. Pass the FULL bodies of README/READ/WRITE as you've drafted them — this tool does not template-substitute. Audience is binary: 'internal' (operator-only) or 'public' (customers/bots can read; the public-write warning will fire on every save). Idempotent on slug: re-calling refreshes the registered system IN PLACE (files are never overwritten, the home is never re-derived, a live Fold binding is never touched); it will not move an existing system.",
    parameters: {
      type: "object",
      required: ["slug", "title", "audience", "readme", "read", "write", "categories"],
      properties: {
        slug: {
          type: "string",
          description:
            "Kebab-case identifier, lowercase, 1-63 chars. Example: 'easy-support-kb', 'mai-personal'. Becomes the folder name and the registry primary key.",
        },
        title: {
          type: "string",
          description:
            "Human display name for this memory (e.g. 'Acme Support Knowledge Base', \"Sam's notebook\"). REQUIRED — this becomes the README's `# ` heading (the single source of truth for the title) and the name shown on the Memories page. A short descriptive noun phrase, not a section word like 'Summary' or 'Notes'.",
        },
        audience: {
          type: "string",
          enum: ["internal", "public"],
          description:
            "'internal' for operator-only memory. 'public' if customers, bots, or search engines may read it. Public systems trigger a write-warning on every save.",
        },
        readme: {
          type: "string",
          description:
            "Full body of README.md. Lead with a short paragraph that explains what this memory remembers and for whom — this becomes the routing 'purpose' that memory_save uses to pick a destination.",
        },
        read: {
          type: "string",
          description:
            "Full body of READ.md — the consumer contract. Cover: structure map (what's in each folder), Fold project slug if attached, category index, cross-link convention, voice expectations.",
        },
        write: {
          type: "string",
          description:
            "Body of WRITE.md. **Behaviour depends on `style_skill`:**\n" +
            "- If `style_skill` IS set: keep this SHORT. WRITE.md should point at the skill as the canonical source and only carry system-specific overrides or notes (e.g. 'in this system we sub-shard `people/` by team' or 'don't save quarterly revenue figures'). The skill is the writer protocol; WRITE.md is local deltas.\n" +
            "- If `style_skill` is NOT set: pass the full bespoke writer contract — write protocol (inbox-first / direct / hybrid), category catalogue with one-liners, naming, filing decision rules, folder hygiene, dedup. For public systems include a leading warning block listing what must never be saved (credentials, PII, internal hostnames, unreleased details, security info, internal pricing, anything embarrassing if leaked).",
        },
        categories: {
          type: "array",
          items: { type: "string" },
          description:
            "Subfolders to scaffold under memory/concepts/. One name per category (e.g. ['features', 'how-to', 'troubleshooting']). Use [] if the system has no concepts folder (e.g. a flat document archive).",
        },
        access: {
          type: "object",
          description:
            "Optional. Full access.json shape. If omitted, sensible defaults are written: internal → '*' has read+write, 'main' has full; public → '*' has read-only, 'main' has full. You can pass a custom shape to grant specific agents extra access.",
        },
        workspace_path: {
          type: "string",
          description:
            "Optional. Absolute path to the Easy workspace this memory system should live in. Omit to use the shared, pinned \"Memory systems\" workspace (the normal case) — only pass this to place the system in a specific workspace.",
        },
        fold_project: {
          type: "string",
          description:
            "Optional. EXISTING Fold project slug to bind instead of the automatic attach. Omit in the normal case: every new system gets its own Fold project attached and index-verified at create — a memory system without Fold is invisible to context_search and near-useless for recall.",
        },
        extra_folders: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional. Extra top-level folders to create under memory/ in addition to the standard inbox/, concepts/, library/. Use for shapes like events/, sessions/, decisions/ etc. that the agreed contract calls for. inbox/ is created automatically and does not need to appear here.",
        },
        settings: {
          type: "object",
          description:
            "Optional. Per-system settings.json. Shape: `{ sleep: { threshold_files: 10, threshold_minutes: 60, enabled: true }, memory_write_skill: 'memory-style-agent-history' }`. Sleep thresholds default to 10/60/enabled. `memory_write_skill` (optional) names a `memory-style-*` skill that becomes the canonical writer protocol — see the `style_skill` param.",
        },
        style_skill: {
          type: "string",
          description:
            "Optional. Name of a `memory-style-*` skill that describes the writer protocol for this system (e.g. 'memory-style-agent-history', 'memory-style-personal-notebook', 'memory-style-support-kb'). When set, the skill is the canonical source of filing rules — save_memory pulls it alongside the system's WRITE.md. Pass this when the system fits one of the standard style shapes; pass a custom WRITE.md without style_skill when the system is bespoke.",
        },
        include_suggestions: {
          type: "boolean",
          description:
            "Optional. If true, create a top-level suggestions/ folder (outside Fold-indexed memory/) where sandboxed/customer-facing bots can log observations without their writes appearing in their own context_search. Default: true for audience='public', false for audience='internal'.",
        },
        owner_agent: {
          type: "string",
          description:
            "Optional. The single agent that owns this memory system — gets read + write + search-default (s:true), becomes the only entry in `owners`. ALL OTHERS (including `*` and `main`) get no access by default. **Pass this when creating a memory FOR a specific agent (the common case during agent creation).** Omit this when creating a memory the operator/main owns (e.g. a personal notebook, the operator-side knowledge base) — then the default falls back to main-owns-all + `*` fallback per audience.",
        },
        project_id: {
          type: "string",
          description:
            "Project id or exact name. Defaults to the current chat's project. Use project_list to choose another.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const slug = typeof params.slug === "string" ? params.slug.trim() : "";
        if (!SLUG_RE.test(slug)) {
          return err("invalid_slug", `slug must match ${SLUG_RE} (got "${slug}")`);
        }
        const projectIds = resolveCreationProjectIds({ projectId: params.project_id, sessionKey });

        const audience = params.audience === "public" ? "public" : "internal";
        const title = typeof params.title === "string" ? params.title.trim() : "";
        if (!title) {
          return err(
            "missing_title",
            "title is required -- a human display name for this memory (it becomes the README's `# ` heading and the name shown on the Memories page). Without it the memory would show up as a section word like 'Summary'.",
          );
        }
        const readmeBody = typeof params.readme === "string" ? params.readme : "";
        const readMd = typeof params.read === "string" ? params.read : "";
        const writeMd = typeof params.write === "string" ? params.write : "";
        if (!readmeBody || !readMd || !writeMd) {
          return err("missing_files", "readme, read, and write are all required and must be non-empty");
        }
        // Title is the single source of truth for the display name: write it as the
        // README's LEADING `# ` heading (replacing whatever heading the agent led
        // with) so titleFromReadme can never fall through to a `## Summary` section.
        const readme = withTitleHeading(readmeBody, title);
        const categories = Array.isArray(params.categories) ? (params.categories as unknown[]).filter((c) => typeof c === "string") as string[] : [];
        const extraFolders = Array.isArray(params.extra_folders) ? (params.extra_folders as unknown[]).filter((c) => typeof c === "string") as string[] : [];

        const foldProject = typeof params.fold_project === "string" && params.fold_project ? params.fold_project : null;
        const ownerAgent = typeof params.owner_agent === "string" && params.owner_agent.trim()
          ? params.owner_agent.trim()
          : null;

        // Placement (migration-free — the registry is path-based, so new and
        // legacy systems coexist):
        //   1. explicit workspace_path → there, under `memories/<slug>`.
        //   2. an agent's PRIMARY memory → inside the agent's OWN workspace at
        //      `<agent-ws>/memory` (resolved from the agent's registered path),
        //      when that agent has no in-workspace memory yet. Same home as
        //      core-agent provisioning — that's where a forge agent's first
        //      memory lands.
        //   3. otherwise → the shared, pinned "Memory systems" workspace.
        // `owner_agent` drives access/ownership; it only steers LOCATION for the
        // agent's first (primary) memory — extras fall through to the shared home.
        const explicitWs = typeof params.workspace_path === "string" && params.workspace_path ? params.workspace_path : null;
        const agentWs = ownerAgent ? getAgentWorkspacePathSync(ownerAgent) : null;
        let wsPath: string;
        let systemRoot: string;
        if (explicitWs) {
          wsPath = explicitWs;
          systemRoot = path.join(wsPath, "memories", slug);
        } else if (agentWs && !existsSync(path.join(agentWs, "memory"))) {
          wsPath = agentWs;
          systemRoot = path.join(agentWs, "memory");
        } else {
          wsPath = (await ensureMemorySystemsWorkspace()).localPath;
          systemRoot = path.join(wsPath, "memories", slug);
        }
        if (!wsPath) {
          return err("missing_workspace", "workspace_path is required (no default available in this context)");
        }

        // Re-create semantics: an existing registered system is refreshed IN
        // PLACE — placement is never re-derived for a live slug. Placement
        // depends on transient state (does the owner agent exist yet? does
        // <agent-ws>/memory exist?), so a second create for the same slug can
        // resolve to a DIFFERENT home; honouring that would silently split
        // the system from its Fold index (live incident: easy-support-kb was
        // created once before its agent existed and once after — new files
        // landed in the new home while Fold kept indexing the abandoned one).
        // An explicit workspace_path that disagrees with the registered home
        // is a MOVE, which this tool does not do — fail loudly instead.
        const existingRow = getMemorySystem(slug);
        if (existingRow && contractFilesPresent(existingRow.system_root)) {
          if (explicitWs && path.join(explicitWs, "memories", slug) !== existingRow.system_root) {
            return err(
              "exists_elsewhere",
              `memory system "${slug}" already lives at ${existingRow.system_root}; create refreshes in place and never moves a system. To relocate it, move the files and re-point the index (fold_relocate / the migrate-memory-systems path).`,
            );
          }
          wsPath = existingRow.workspace_path;
          systemRoot = existingRow.system_root;
        }

        // Default access. Three shapes (no `p`/promote flag — retired):
        //   1. owner_agent set — that agent owns and gets r/w (and is
        //      auto-included in their context_search, s:true). Everyone
        //      else, including `*` and `main`, gets nothing by default.
        //      Operator can grant other agents read access later via
        //      update_access; setting `s:false` lets them query
        //      explicitly without polluting their default fan-out.
        //   2. No owner_agent, audience=public — `*` gets read-only,
        //      `main` gets read+write. Both auto-search.
        //   3. No owner_agent, audience=internal — `*` and `main` both
        //      get read+write. Both auto-search.
        let defaultAccess: AccessJson;
        if (ownerAgent) {
          defaultAccess = {
            audience,
            owners: [ownerAgent],
            agents: {
              "*": { r: false, w: false, s: false },
              [ownerAgent]: { r: true, w: true, s: true },
            },
          };
        } else if (audience === "public") {
          defaultAccess = {
            audience: "public",
            owners: ["main"],
            agents: {
              "*":    { r: true, w: false, s: false },
              "main": { r: true, w: true,  s: true  },
            },
          };
        } else {
          defaultAccess = {
            audience: "internal",
            owners: ["main"],
            agents: {
              "*":    { r: true, w: true, s: true },
              "main": { r: true, w: true, s: true },
            },
          };
        }
        let access: AccessJson = defaultAccess;
        if (params.access && typeof params.access === "object") {
          const validated = parseAccessJson(JSON.stringify(params.access));
          if (!validated.ok) return err("invalid_access", validated.error);
          access = validated.value;
          if (access.audience !== audience) {
            return err("audience_mismatch", `access.audience (${access.audience}) does not match audience parameter (${audience})`);
          }
          // EXPLICIT guard: a custom access blob that strips the owner's
          // search-default would mint a memory its own agent can never recall
          // from (fan-out honours owners and named s:true only — never `*`).
          if (ownerAgent && !access.owners.includes(ownerAgent) && access.agents[ownerAgent]?.s !== true) {
            return err(
              "owner_not_searchable",
              `access would leave owner_agent "${ownerAgent}" outside its own context_search fan-out: put it in owners[] or give it a named { s: true } row (the "*" row is ignored by fan-out).`,
            );
          }
        }

        const includeSuggestions = typeof params.include_suggestions === "boolean"
          ? params.include_suggestions
          : audience === "public";

        await fs.mkdir(systemRoot, { recursive: true });

        // Layout:
        //   <root>/system/                — operator internals: access.json,
        //                                   settings.json, changelog.md,
        //                                   sleep-log.md. Never searched.
        //   <root>/memory/                — Fold-indexed, consumer-visible.
        //     memory/inbox/               — pending entries (Fold-indexed so
        //                                   they're recallable from save time).
        //     memory/concepts/<cats>/
        //     memory/library/
        //     memory/<extra-folders>/
        //   <root>/suggestions/ (opt)     — bot-write channel, NOT Fold-indexed.
        await fs.mkdir(path.join(systemRoot, "system"), { recursive: true });
        const memoryDir = path.join(systemRoot, "memory");
        await fs.mkdir(memoryDir, { recursive: true });
        await fs.mkdir(path.join(memoryDir, "inbox"), { recursive: true });
        await fs.mkdir(path.join(memoryDir, "library"), { recursive: true });
        await fs.mkdir(path.join(memoryDir, "events"), { recursive: true });
        // user/ — the operator's own drop space (organize-once zone; see settings.zones)
        await fs.mkdir(path.join(memoryDir, "user"), { recursive: true });
        if (categories.length > 0) {
          await fs.mkdir(path.join(memoryDir, "concepts"), { recursive: true });
          for (const c of categories) {
            await fs.mkdir(path.join(memoryDir, "concepts", c), { recursive: true });
          }
        }
        for (const extra of extraFolders) {
          await fs.mkdir(path.join(memoryDir, extra), { recursive: true });
        }
        if (includeSuggestions) {
          await fs.mkdir(path.join(systemRoot, "suggestions"), { recursive: true });
        }

        // settings.json — sleep thresholds + enabled flag + memory_write_skill
        const styleSkillParam = typeof params.style_skill === "string" && params.style_skill.trim()
          ? params.style_skill.trim()
          : null;
        const settingsStyleSkill = typeof (params.settings as any)?.memory_write_skill === "string" && (params.settings as any).memory_write_skill.trim()
          ? (params.settings as any).memory_write_skill.trim()
          : null;
        const settings: MemorySystemSettings = {
          sleep: {
            threshold_files: typeof (params.settings as any)?.sleep?.threshold_files === "number" ? (params.settings as any).sleep.threshold_files : DEFAULT_SETTINGS.sleep.threshold_files,
            threshold_minutes: typeof (params.settings as any)?.sleep?.threshold_minutes === "number" ? (params.settings as any).sleep.threshold_minutes : DEFAULT_SETTINGS.sleep.threshold_minutes,
            enabled: typeof (params.settings as any)?.sleep?.enabled === "boolean" ? (params.settings as any).sleep.enabled : DEFAULT_SETTINGS.sleep.enabled,
          },
          // style_skill param wins over settings.memory_write_skill (the param
          // is the dedicated knob; settings is the override slot)
          memory_write_skill: styleSkillParam ?? settingsStyleSkill,
          // Zones: honor a caller-supplied set, else the default
          // (inbox/concepts/events curated, library sharded, user organize-once).
          zones: Array.isArray((params.settings as any)?.zones)
            ? (params.settings as any).zones
            : DEFAULT_ZONES.map((z) => ({ ...z })),
        };
        // Don't overwrite an existing settings.json (idempotency)
        try {
          await fs.access(path.join(systemRoot, "system", "settings.json"));
        } catch {
          writeSettings(systemRoot, settings);
        }

        // Contract files — never overwrite existing
        const wrote: string[] = [];
        const skipped: string[] = [];

        async function writeIfMissing(rel: string, body: string) {
          const full = path.join(systemRoot, rel);
          try {
            await fs.access(full);
            skipped.push(rel);
          } catch {
            await fs.writeFile(full, body, "utf-8");
            wrote.push(rel);
          }
        }

        await writeIfMissing("README.md", readme.endsWith("\n") ? readme : readme + "\n");
        await writeIfMissing("READ.md", readMd.endsWith("\n") ? readMd : readMd + "\n");
        await writeIfMissing("WRITE.md", writeMd.endsWith("\n") ? writeMd : writeMd + "\n");
        // access.json lives under system/ — operator config, never searched.
        await writeIfMissing(path.join("system", "access.json"), JSON.stringify(access, null, 2) + "\n");

        // Register in SQLite. fold_project stays ABSENT unless the operator
        // explicitly named one: registerMemorySystem treats explicit null as
        // "clear the binding" (the unbind path), so passing the unset param
        // through as null wiped the slug half of a live binding on every
        // re-create — the half-bound state the attach tool then refused to
        // repair.
        const row = registerMemorySystem({
          slug,
          workspace_path: wsPath,
          system_root: systemRoot,
          ...(foldProject ? { fold_project: foldProject } : {}),
          is_legacy_engram: false,
        });
        setEntityProjects("memory", slug, projectIds);
        // Sync settings.json values into the row (thresholds, sleep_enabled)
        applySettingsToRow(slug);
        log("create", {
          slug,
          audience,
          workspace: wsPath,
          system_root: systemRoot,
          categories: categories.length,
          extras: extraFolders.length,
          suggestions: includeSuggestions,
          wrote: wrote.length,
          skipped: skipped.length,
          sleep_enabled: settings.sleep.enabled,
          threshold_files: settings.sleep.threshold_files,
          threshold_minutes: settings.sleep.threshold_minutes,
          memory_write_skill: settings.memory_write_skill,
        });
        emitMemorySystemsUpdated(slug, { action: "create" });

        // Best-effort: EVERY new system gets its own Fold project so it's
        // searchable out of the box — without one the system is INVISIBLE to
        // context_search fan-out, whatever access.json says (live incident
        // 2026-07-04: `random-memories` landed in the shared workspace, the
        // old agent-primary-only guard skipped the attach, and the owner's
        // recall came back empty until a manual memory_system_attach_fold).
        // No-op when Fold isn't configured or the operator named an explicit
        // fold_project; on the refresh path this also heals dead/half
        // bindings. Never fails the create. After the attach, trigger +
        // VERIFY initial indexing: local fold projects get no initial scan at
        // creation and k8s tenants run fold's file watcher off, so without an
        // explicit reindex a re-created system with existing files sits at 0
        // memories forever.
        let foldIndexing: import("./fold-manager.js").MemorySystemIndexOutcome | null = null;
        if (!foldProject) {
          try {
            const { attachFoldToMemorySystem, ensureMemorySystemIndexed } = await import("./fold-manager.js");
            const project = await attachFoldToMemorySystem(slug);
            if (project) {
              foldIndexing = await ensureMemorySystemIndexed(slug, { poll: true, timeoutMs: 15_000 });
              if (foldIndexing.status === "verify_failed" || foldIndexing.status === "error") {
                log("fold-index-verify-failed", { slug, ...foldIndexing });
              }
            }
          } catch (err) {
            // Non-fatal — the memory is fully usable, just not yet searchable
            // (attach later via the UI / fold-api). But LOG the real cause: a
            // silent no-index (Fold unreachable, root_path rejected, slug
            // exhausted) must be diagnosable, not invisible. This catch used to
            // swallow everything, which hid a fold_project=null on forged agents.
            log("fold-auto-attach-failed", { slug, error: err instanceof Error ? err.message : String(err) });
            foldIndexing = { status: "error", memory_count: null, source_files: 0, error: err instanceof Error ? err.message : String(err) };
          }
        }

        // EXPLICIT search-context check (operator directive 2026-07-04):
        // verify the intended searchers will ACTUALLY get this system in
        // their context_search fan-out — the access half (owner / named
        // s:true) AND the Fold half (project bound + resolvable context
        // source) — via the SAME resolver context_search uses. Creation
        // still succeeds on a failed leg (files + registration are valid);
        // the warning says exactly what to repair.
        const finalRow = getMemorySystem(slug);
        const expectedSearchers = Array.from(
          new Set([
            ...(finalRow?.access_json.owners ?? []),
            ...Object.entries(finalRow?.access_json.agents ?? {})
              .filter(([name, a]) => name !== "*" && a?.s === true)
              .map(([name]) => name),
          ]),
        );
        let searchContext: import("../context-sources.js").MemorySystemSearchSubscription[] = [];
        if (expectedSearchers.length > 0) {
          try {
            const cs = await import("../context-sources.js");
            // The attach above only SCHEDULES a source sync — sync now so the
            // fresh Fold project is resolvable before we verify.
            try { await cs.syncSources(); } catch { /* offline — the verify below reports it */ }
            searchContext = cs.verifyMemorySystemSearchSubscriptions(slug, expectedSearchers);
          } catch (e) {
            log("search-context-verify-failed", { slug, error: e instanceof Error ? e.message : String(e) });
          }
        }
        const notSubscribed = searchContext.filter((s) => !s.subscribed);
        if (notSubscribed.length > 0) {
          log("search-context-not-subscribed", {
            slug,
            agents: notSubscribed.map((s) => s.agent).join(","),
          });
        }

        // `created` must be honest: a re-call on an existing system writes no
        // files and DROPS the supplied readme/read/write/categories (seed-once
        // by design) — reporting created:true there let callers believe their
        // config took effect (live incident: easy-support-kb re-create).
        const createdNow = wrote.length > 0;
        // A create that leaves the fold project at 0 while source files exist
        // must be loud — the KB pipeline's whole failure mode was "created
        // fine, indexed nothing, nobody told anyone".
        const indexingFailed = foldIndexing?.status === "verify_failed" || foldIndexing?.status === "error";
        return ok({
          created: createdNow,
          ...(createdNow ? {} : { refreshed_existing: true }),
          slug,
          system_root: systemRoot,
          wrote,
          skipped,
          audience,
          purpose: row.purpose,
          ...(foldIndexing ? { fold_indexing: foldIndexing } : {}),
          ...(indexingFailed ? { fold_indexing_error: foldIndexing?.error ?? "fold index verification failed" } : {}),
          ...(searchContext.length > 0 ? { search_context: searchContext } : {}),
          message: (createdNow
            ? `Created memory system "${slug}" at ${systemRoot}. ${wrote.length} files written, ${skipped.length} already existed. Registered in the Memories page.`
            : `Memory system "${slug}" ALREADY EXISTS at ${systemRoot} — registry row refreshed, NO files changed, and the readme/read/write/categories you passed were NOT applied (existing files win). Edit the files on disk (or the Memories page) to change them.`)
            + (indexingFailed ? ` WARNING: Fold indexing could not be verified — ${foldIndexing?.error ?? "unknown"}.` : "")
            + (notSubscribed.length > 0
              ? ` WARNING: NOT auto-searchable yet for ${notSubscribed.map((s) => `${s.agent} (${s.reason})`).join("; ")}. A memory system outside context_search fan-out is effectively invisible — repair before relying on it.`
              : searchContext.length > 0
                ? ` Verified: auto-searchable via context_search for ${searchContext.map((s) => s.agent).join(", ")}.`
                : ""),
        });
      } catch (e: any) {
        return err("create_failed", e?.message ?? String(e));
      }
    },
  };
}
