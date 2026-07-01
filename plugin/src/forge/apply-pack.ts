import * as fs from "fs/promises";
import * as nodePath from "path";
import { getConfigPath } from "../openclaw-paths.js";
import type { AgentSpec } from "./agent-spec.js";

/** Minimal logger surface (matches `api.logger`). */
export interface ForgeLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

/**
 * Render an owner-facts "## About the owner" section for USER.md from the spec's
 * ownerProfile. Returns null when no field carries content. Kept as plain markdown
 * appended to the existing USER.md so the worker template's operator-contact info
 * survives -- this just fills in WHO the operator concretely is.
 */
function renderOwnerSection(owner: NonNullable<AgentSpec["ownerProfile"]>): string | null {
  const lines: string[] = [];
  const add = (label: string, val?: string) => {
    const v = (val ?? "").trim();
    if (v) lines.push(`- **${label}:** ${v}`);
  };
  add("Name", owner.name);
  add("What to call them", owner.callThem);
  add("Pronouns", owner.pronouns);
  add("Timezone", owner.timezone);
  add("Communication", owner.commPrefs);
  add("Notes", owner.notes);
  if (lines.length === 0) return null;
  return [
    "## About the owner",
    "",
    "_Seeded at creation from what the platform owner shared. Keep it current as you learn more._",
    "",
    ...lines,
  ].join("\n");
}

export interface ApplyPackToAgentParams {
  /** The new agent's own workspace directory (where ROLE.md, skills/ live). */
  workspaceDir: string;
  /** The id the agent was actually created under. */
  newAgentId: string;
  /** The spec being committed (catalogue, synthesised, or manual). */
  draft: AgentSpec;
  /**
   * Absolute path to the pack's `skills/` directory whose bodies to install
   * into `<workspaceDir>/skills/`. Omit to skip the install step. The
   * `agent.forge.commit` handler resolves this from `draft.sourceTemplateId`
   * via `bundledTemplatesDir()`; the live-synthesis hook passes the freshly
   * synthesised pack dir directly (no catalogue id needed).
   */
  packSkillsDir?: string;
  logger: ForgeLogger;
}

export interface ApplyPackResult {
  /** Slugs written to prompt-config.json as force-loaded. */
  forceLoaded: string[];
  /** Slugs written to prompt-config.json as hinted. */
  hinted: string[];
  /** Count of KNOWLEDGE/ files the draft carried. */
  knowledgeWritten: number;
  /** Pack skill slugs newly installed into <workspace>/skills/. */
  installedSkills: string[];
  /**
   * True when the pack shipped a `welcome-pek.md` (first-meeting instructions)
   * and it was installed into the agent's workspace. Callers surface a "first
   * meeting" link so the operator can open the agent's onboarding chat. Manual /
   * craft specs (no pack) leave this false -- no first meeting is offered.
   */
  welcomeMeeting: boolean;
  /**
   * True when the agent got its own `example-prompts.md` (chat-home starters) --
   * either from `draft.examplePrompts` or a pack-shipped `example-prompts.md`.
   * When false the agent falls back at runtime to main's default prompts.
   */
  examplePromptsWritten: boolean;
}

/**
 * Layer a forged pack onto a freshly-created agent. This is the forge-grade
 * provisioning that turns a bare `agent_create` result into a real agent:
 *
 *   1. Overwrite ROLE.md with the pack body + a first-person identity anchor
 *   2. Write KNOWLEDGE/ seed files (sandbox packs ship a corpus)
 *   3. Write ONBOARDING.md for sandboxed agents
 *   4. Persist skills.forceLoaded to prompt-config.json (so the pack sticks)
 *   5. Tag the agent (category from template, or domain fallback)
 *   6. Install the pack's bundled skill bodies into <workspace>/skills/
 *   7. Overwrite the avatar with the pack's bytes
 *   8. Install the pack's welcome-pek.md (first-meeting instructions)
 *   9. Owner-seed USER.md (internal workers only) so it knows the owner
 *  10. Install example-prompts.md (chat-home starters) from spec or pack
 *
 * Extracted from `agent.forge.commit` so EVERY creation path (the Forge UI,
 * the conversational create-agent worker flow, and the live-synthesis hook)
 * runs the same layering -- no path can mint a blank shell. See
 * planning/agent-forge-v2/README.md §4.
 *
 * Every step is individually try/caught and best-effort: a failure in one
 * (e.g. avatar decode) must not abort the others. The agent already exists by
 * the time this runs.
 */
export async function applyPackToAgent(params: ApplyPackToAgentParams): Promise<ApplyPackResult> {
  const { workspaceDir, newAgentId, draft, packSkillsDir, logger } = params;
  const installedSkills: string[] = [];

  // Re-derive the identity scalars from the draft so this helper is
  // self-contained -- callers don't have to thread trimmed copies through.
  const name = (draft.name ?? "").trim();
  const title = (draft.title ?? "").trim();
  const description = (draft.description ?? "").trim();
  const roleBody = (draft.roleBody ?? "").trim();
  const draftId = (draft.id ?? "").trim();

  // 1) Overwrite ROLE.md with the draft body, prepended with a
  //    first-person identity anchor so the agent knows its own name.
  //    Pack ROLE.md files are written in impersonal third person
  //    ("Builds responsive web apps...") -- without this header the
  //    agent refers to itself in the third person or ignores its name.
  try {
    const identityHeader = [
      "# Identity",
      "",
      `You are **${name || title}**. Speak in the first person; never refer to yourself in the third person.`,
      "",
    ].join("\n");
    // Guarantee ROLE.md always carries a real definition -- never just the
    // identity header. When the pack ships no body (manual / blank specs),
    // write a thin-but-real "# Role" from the spec's description/domain. This
    // is the lightweight stand-in for the deferred blank-shell guard (operator:
    // "some definition is enough") -- every forged agent gets identity + a role.
    const roleDefinition = roleBody || [
      "",
      "# Role",
      "",
      description || `A ${(draft.domain ?? "general").trim() || "general"} specialist.`,
      "",
    ].join("\n");
    const fullRole = `${identityHeader}${roleDefinition}`;
    await fs.writeFile(nodePath.join(workspaceDir, "ROLE.md"), fullRole + "\n", "utf-8");
  } catch (err) {
    logger.warn(`[forge.commit] failed to write ROLE.md for ${newAgentId}: ${err}`);
  }

  // 2) Write KNOWLEDGE/ files (sandbox packs ship with a seed corpus).
  //    Paths are relative to the workspace ("KNOWLEDGE/foo.md"). Only
  //    UTF-8 text for v1; binary assets go through the Files UI later.
  const knowledge = Array.isArray(draft.knowledge) ? draft.knowledge : [];
  for (const file of knowledge) {
    if (!file?.path || typeof file.path !== "string") continue;
    if (typeof file.content !== "string") continue;
    // Defensive: refuse absolute or parent-dir-escaping paths
    const rel = file.path.replace(/^[/\\]+/, "");
    if (rel.includes("..")) continue;
    const absPath = nodePath.join(workspaceDir, rel);
    try {
      await fs.mkdir(nodePath.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, file.content, "utf-8");
    } catch (err) {
      logger.warn(`[forge.commit] failed to write ${rel} for ${newAgentId}: ${err}`);
    }
  }

  // 3) Write ONBOARDING.md for sandboxed agents. This file is
  //    always-loaded in the prompt (via ALWAYS_LOADED_FILES) when
  //    present, so the agent's first response tells the customer it
  //    needs configuring before it can help. Once onboarding is
  //    complete, the agent (or the operator via main) deletes the
  //    file and the instruction disappears from future sessions.
  if (draft.sandbox) {
    const onboardingPath = nodePath.join(workspaceDir, "ONBOARDING.md");
    try {
      await fs.writeFile(onboardingPath, [
        "# Onboarding required",
        "",
        "You have not been configured yet. Before you can help anyone, you need",
        "to understand what your job is and how to do it.",
        "",
        "**Do not attempt to answer user questions or perform tasks.** Instead:",
        "",
        "1. Introduce yourself briefly (your name and general role).",
        "2. Explain that you need to be set up before you can help.",
        "3. Ask what information, knowledge, or instructions you need to do",
        "   your job well -- product details, FAQs, tone guidelines, escalation",
        "   rules, anything the operator wants you to know.",
        "4. Once the operator has provided what you need, save it to your",
        "   KNOWLEDGE/ folder, then call the `onboarding_complete` tool to",
        "   mark setup as done (this deletes ONBOARDING.md for you).",
        "",
        "After deleting this file you are fully operational and can serve users.",
      ].join("\n") + "\n", "utf-8");
    } catch (err) {
      logger.warn(`[forge.commit] failed to write ONBOARDING.md for ${newAgentId}: ${err}`);
    }
  }

  // 4) Persist skills.forceLoaded to prompt-config.json. Without this,
  //    non-sandbox workers get the role-default force-load (based on
  //    agent id match in ROLE_FORCE_DEFAULTS) -- but a newly-forged
  //    agent has a unique id so the defaults wouldn't apply. Writing
  //    the list explicitly makes pack-shipped skill sets stick.
  const forceLoaded = Array.isArray(draft.skills?.forceLoaded)
    ? (draft.skills!.forceLoaded as string[]).map(String).filter(Boolean)
    : [];
  const hinted = Array.isArray(draft.skills?.hinted)
    ? (draft.skills!.hinted as string[]).map(String).filter(Boolean)
    : [];
  try {
    const {
      readPromptConfig,
      writePromptConfig,
      getDefaultConfig,
      inferPromptConfigRoleHint,
      buildForgedSkillsConfig,
    } = await import("../prompt-config.js");
    const existing = await readPromptConfig(workspaceDir);
    const promptRoleHint = inferPromptConfigRoleHint({
      agentId: draft.sourceTemplateId ?? draftId ?? newAgentId,
      domain: draft.domain,
      title,
      description,
      sandbox: !!draft.sandbox,
    });
    const base = existing ?? getDefaultConfig(promptRoleHint);
    const mergedSkillsConfig = buildForgedSkillsConfig({
      agentId: draft.sourceTemplateId ?? draftId ?? newAgentId,
      domain: draft.domain,
      title,
      description,
      sandbox: !!draft.sandbox,
      forceLoaded,
      hinted,
    });
    await writePromptConfig(workspaceDir, {
      ...base,
      skills: mergedSkillsConfig,
    });
  } catch (err) {
    logger.warn(`[forge.commit] failed to persist skills for ${newAgentId}: ${err}`);
  }

  // 5) Tag the new agent. Fresh installs only seed Management +
  //    System tags; without this the forged agent would land in the
  //    UI untagged and orphaned from the category sort. Precedence:
  //      - sandbox? → "Customer Facing"
  //      - template's `category` (from the source pack) → that name
  //      - otherwise → title-case domain, or "Custom"
  try {
    const { setAgentTags } = await import("../agent-tags.js");
    const tags: string[] = [];
    if (draft.sandbox) tags.push("Customer Facing");
    let categoryTag: string | null = null;
    if (draft.sourceTemplateId) {
      try {
        const { getTemplate } = await import("../template-registry.js");
        const tmpl = await getTemplate(draft.sourceTemplateId);
        const cat = tmpl?.category?.trim();
        if (cat) categoryTag = cat;
      } catch {
        // fall through to domain-based fallback
      }
    }
    if (!categoryTag) {
      const domain = (draft.domain ?? "").trim();
      categoryTag = domain
        ? domain.charAt(0).toUpperCase() + domain.slice(1)
        : "Custom";
    }
    if (!tags.includes(categoryTag)) tags.push(categoryTag);
    if (tags.length > 0) setAgentTags(newAgentId, tags);
  } catch (err) {
    logger.warn(`[forge.commit] failed to tag ${newAgentId}: ${err}`);
  }

  // 6) Install the pack's bundled skills into the new agent's OWN
  //    workspace (<workspace>/skills/) -- not the shared global dir --
  //    so a pack belongs to the agent forged from it. The force-load
  //    resolver (resolveSkillVisibility), skills_load (resolveSkill),
  //    skills_search and the skills.status UI all read <workspace>/skills/
  //    first, so the force-loaded / hinted slugs in prompt-config.json
  //    resolve from the agent's own copy. Seed-once: never overwrite a
  //    skill the operator may have already customised.
  //
  //    `packSkillsDir` is resolved by the CALLER -- catalogue packs via
  //    bundledTemplatesDir()/packs/<id>/skills, live-synthesised packs via
  //    the synthesis output dir -- so this no longer hard-depends on a
  //    catalogue `sourceTemplateId`. Omitting it skips the install.
  if (packSkillsDir) {
    try {
      const agentSkillsDir = nodePath.join(workspaceDir, "skills");
      await fs.mkdir(agentSkillsDir, { recursive: true });
      // Install EVERY skill body the pack ships, not just forceLoaded ∪ hinted.
      // A pack's force-loaded `<craft>-core` skill is a ROUTER that loads its branch
      // skills on demand, so the branches must be on disk even though they are not
      // listed in skills.yaml `hinted`. Enumerate the pack's skills/ dir directly.
      const packSkillDirEntries = await fs.readdir(packSkillsDir, { withFileTypes: true }).catch(() => [] as Array<{ isDirectory(): boolean; name: string }>);
      const packSkillSlugs = packSkillDirEntries.filter((e) => e.isDirectory()).map((e) => e.name);
      for (const slug of packSkillSlugs) {
        const src = nodePath.join(packSkillsDir, slug);
        const dest = nodePath.join(agentSkillsDir, slug);
        try {
          await fs.access(dest);
          continue; // already present -- leave operator edits alone
        } catch { /* not installed yet */ }
        try {
          await fs.access(nodePath.join(src, "SKILL.md"));
        } catch {
          continue; // pack doesn't ship this slug
        }
        try {
          await fs.cp(src, dest, { recursive: true });
          // Normalise the frontmatter `name:` to match the directory
          // slug. Some packs ship SKILL.md with a human-friendly name
          // (e.g. "Short-Video Editing Coach") which breaks every
          // downstream lookup: prompt-config, skills.yaml, agent
          // allow-lists and the UI's forceLoadedSet all key on the
          // slug. If they disagree, the skill gets enabled + copied
          // but shows up under the wrong name in skills.status and
          // categorise() never tags it as force-loaded or hinted.
          try {
            const destSkillMd = nodePath.join(dest, "SKILL.md");
            const raw = await fs.readFile(destSkillMd, "utf-8");
            // Match the first `name:` line inside the leading
            // frontmatter block (between the first two --- markers).
            const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
            if (fmMatch) {
              const fm = fmMatch[1];
              const nameLine = /^name:\s*(.*)$/m.exec(fm);
              const currentName = nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, "") : null;
              if (currentName !== slug) {
                const newFm = nameLine
                  ? fm.replace(/^name:\s*.*$/m, `name: ${slug}`)
                  : `name: ${slug}\n${fm}`;
                const rewritten = raw.replace(fmMatch[0], `---\n${newFm}\n---`);
                await fs.writeFile(destSkillMd, rewritten, "utf-8");
                logger.info(`[forge.commit] normalised SKILL.md name for ${slug} (was: ${currentName ?? "(none)"})`);
              }
            }
          } catch (err) {
            logger.warn(`[forge.commit] failed to normalise skill frontmatter for ${slug}: ${err}`);
          }
          installedSkills.push(slug);
        } catch (err) {
          logger.warn(`[forge.commit] failed to install skill ${slug} for ${newAgentId}: ${err}`);
        }
      }
      if (installedSkills.length > 0) {
        logger.info(`[forge.commit] installed ${installedSkills.length} pack skill(s) for ${newAgentId}: ${installedSkills.join(", ")}`);
        // Refresh the search index so the UI sees the new skills on
        // the next skills.status call, without needing a restart.
        try {
          const { refreshSkillIndex } = await import("../skills-sync.js");
          await refreshSkillIndex(logger);
        } catch (err) {
          logger.warn(`[forge.commit] failed to refresh skill index: ${err}`);
        }
      }
    } catch (err) {
      logger.warn(`[forge.commit] pack skill install failed for ${newAgentId}: ${err}`);
    }
  }

  // 7) Overwrite the agent's avatar with the pack's bytes. agent_create
  //    has already copied a domain-fallback webp to <workspace>/avatar.webp
  //    and set identity.avatar = "avatar.webp" in openclaw.json. If we
  //    write to avatar.png here (old code) the operator sees the generic
  //    fallback because identity still points at avatar.webp. Instead,
  //    decode the pack's data URL and OVERWRITE whichever of avatar.webp
  //    / avatar.png the mime says, so the identity target is correct.
  if (draft.avatarDataUrl) {
    try {
      const match = /^data:([^;]+);base64,(.+)$/.exec(draft.avatarDataUrl);
      if (match) {
        const mime = match[1].toLowerCase();
        const bytes = Buffer.from(match[2], "base64");
        const filename = mime.includes("png") ? "avatar.png" : "avatar.webp";
        await fs.writeFile(nodePath.join(workspaceDir, filename), bytes);
        // If the pack ships a PNG (rare -- most are webp), update the
        // identity to point at the PNG, otherwise keep avatar.webp
        // which agent_create already set.
        if (filename === "avatar.png") {
          try {
            const cfgPath = getConfigPath();
            const cfg = JSON.parse(await fs.readFile(cfgPath, "utf-8"));
            const entry = (cfg.agents?.list ?? []).find((a: any) => a.id === newAgentId);
            if (entry?.identity) {
              entry.identity.avatar = "avatar.png";
              await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
            }
          } catch {
            // Non-fatal; avatar file is still on disk, identity is slightly stale.
          }
        }
      }
    } catch (err) {
      logger.warn(`[forge.commit] failed to write avatar for ${newAgentId}: ${err}`);
    }
  }

  // 8) Install the pack's welcome-pek.md (first-meeting instructions) into the
  //    agent's workspace. Packs ship welcome-pek.md at the pack ROOT -- a sibling
  //    of skills/ -- so it lives at dirname(packSkillsDir) for BOTH bundled and
  //    synthesised packs (materialisePack returns <root>/skills for each). When
  //    present, the create flow surfaces a "first meeting" link; clicking it
  //    lands on /chat/agent/<id>/aa/welcome, whose hidden kickoff tells the agent
  //    to read welcome-pek.md + USER.md and run its onboarding chat. Manual /
  //    craft specs ship no pack (packSkillsDir omitted) -> no welcome-pek ->
  //    welcomeMeeting stays false and no first meeting is offered.
  let welcomeMeeting = false;
  if (packSkillsDir) {
    try {
      const welcomeSrc = nodePath.join(nodePath.dirname(packSkillsDir), "welcome-pek.md");
      const welcomeBody = await fs.readFile(welcomeSrc, "utf-8").catch(() => null);
      if (welcomeBody != null) {
        await fs.writeFile(nodePath.join(workspaceDir, "welcome-pek.md"), welcomeBody, "utf-8");
        welcomeMeeting = true;
        logger.info(`[forge.commit] installed welcome-pek.md (first meeting) for ${newAgentId}`);
      }
    } catch (err) {
      logger.warn(`[forge.commit] failed to install welcome-pek.md for ${newAgentId}: ${err}`);
    }
  }

  // 9) Owner-seed USER.md. So an internal worker knows who the platform owner is
  //    from birth -- and the first-meeting pre-fill walks in already configured
  //    (welcome-pek tells the agent to read USER.md). USER.md is per-agent +
  //    seed-once + runtime-write-protected; the create flow seeds it server-side
  //    here (the protected runtime path can't). NEVER for sandboxed
  //    customer-facing agents -- they serve external customers, not the owner, so
  //    the owner's profile must not leak to them. Append (not overwrite) so the
  //    worker template's operator-contact info survives; idempotent on re-run.
  if (!draft.sandbox && draft.ownerProfile) {
    const ownerSection = renderOwnerSection(draft.ownerProfile);
    if (ownerSection) {
      try {
        const userPath = nodePath.join(workspaceDir, "USER.md");
        let existing = "";
        try { existing = await fs.readFile(userPath, "utf-8"); } catch { /* none seeded yet */ }
        if (!existing.includes("## About the owner")) {
          const base = existing.trimEnd();
          const next = base
            ? `${base}\n\n${ownerSection}`
            : `# USER.md - About Your Human\n\n${ownerSection}`;
          await fs.writeFile(userPath, next + "\n", "utf-8");
          logger.info(`[forge.commit] seeded USER.md owner facts for ${newAgentId}`);
        }
      } catch (err) {
        logger.warn(`[forge.commit] failed to seed USER.md owner facts for ${newAgentId}: ${err}`);
      }
    }
  }

  // 10) Install example-prompts.md (the chat-home starter prompts shown under the
  //     composer on a new chat). Two sources, spec wins: an explicit
  //     draft.examplePrompts array (agent-composed on the craft/conversational
  //     paths) is written verbatim (one prompt per blank-line paragraph, the
  //     format resolveExamplePrompts parses); otherwise a pack-shipped
  //     example-prompts.md at the pack ROOT is copied (sibling of skills/, same
  //     as welcome-pek.md -- works for bundled + synthesised). When neither
  //     exists the agent falls back at runtime to main's default-example-prompts.md.
  let examplePromptsWritten = false;
  try {
    const promptsDest = nodePath.join(workspaceDir, "example-prompts.md");
    const specPrompts = Array.isArray(draft.examplePrompts)
      ? draft.examplePrompts.map((p) => String(p ?? "").trim()).filter(Boolean)
      : [];
    if (specPrompts.length > 0) {
      const body = `<!-- Chat-home starter prompts, seeded at creation. One prompt per blank-line paragraph. -->\n\n${specPrompts.join("\n\n")}\n`;
      await fs.writeFile(promptsDest, body, "utf-8");
      examplePromptsWritten = true;
      logger.info(`[forge.commit] seeded ${specPrompts.length} example prompt(s) for ${newAgentId}`);
    } else if (packSkillsDir) {
      const promptsSrc = nodePath.join(nodePath.dirname(packSkillsDir), "example-prompts.md");
      const promptsBody = await fs.readFile(promptsSrc, "utf-8").catch(() => null);
      if (promptsBody != null) {
        await fs.writeFile(promptsDest, promptsBody, "utf-8");
        examplePromptsWritten = true;
        logger.info(`[forge.commit] installed pack example-prompts.md for ${newAgentId}`);
      }
    }
  } catch (err) {
    logger.warn(`[forge.commit] failed to install example-prompts.md for ${newAgentId}: ${err}`);
  }

  return { forceLoaded, hinted, knowledgeWritten: knowledge.length, installedSkills, welcomeMeeting, examplePromptsWritten };
}
