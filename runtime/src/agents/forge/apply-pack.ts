import * as fs from "fs/promises";
import * as nodePath from "path";
import { agentPictureDigest } from "../../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { everyPieceMatches } from "../../media/base64.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { copyPinnedTree } from "../../workspaces/pinned-copy.js";
import { withPinnedFolder } from "../../workspaces/pinned-tree.js";
import { profileRoleText } from "../agent-profiles/creation.js";
import { normaliseAvatarImage } from "../avatar-upload.js";
import type { AgentSpec } from "./agent-spec.js";

/** Minimal logger surface (matches `api.logger`). */
export interface ForgeLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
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
  /**
   * Rebuild the skill search index after a pack installs skills.
   *
   * INJECTED, because the only implementation that can answer correctly lives
   * in the plugin: the runtime's `refreshSkillIndex` needs the roots of the
   * bundled content, and the canon answers them for every layout
   * (`resolvePlayerOneBundledContentDir("")` -- the chunk 23 roots step; the
   * plugin's skills-sync wrapper retired with `boot/init.ts`). Called at
   * most once per apply.
   */
  refreshSkillIndex: (logger: ForgeLogger) => Promise<unknown>;
}

/**
 * The skill slugs a pack installs into an agent's `<workspace>/skills/`: every
 * directory of its `skills/` that holds a SKILL.md. The forge counts these as
 * the new agent's own before they are on disk, so the names it declares can
 * be checked ahead of creation (#899).
 */
export async function listPackSkillSlugs(packSkillsDir: string | undefined): Promise<string[]> {
  if (!packSkillsDir) {
    return [];
  }
  const entries = await fs
    .readdir(packSkillsDir, { withFileTypes: true })
    .catch(() => [] as Array<{ isDirectory(): boolean; name: string }>);
  const slugs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    try {
      await fs.access(nodePath.join(packSkillsDir, entry.name, "SKILL.md"));
      slugs.push(entry.name);
    } catch {
      /* a directory without a SKILL.md ships no skill */
    }
  }
  return slugs;
}

/** The bytes of a `data:<type>;base64,<data>` text (checked in pieces: one pattern can overflow the stack), or null. */
export function decodePackAvatarDataUrl(dataUrl: string): Buffer | null {
  const semicolon = dataUrl.indexOf(";");
  if (!dataUrl.startsWith("data:") || semicolon <= "data:".length) {
    return null;
  }
  if (!dataUrl.startsWith(";base64,", semicolon)) {
    return null;
  }
  const body = dataUrl.slice(semicolon + ";base64,".length);
  if (!everyPieceMatches(body, /^[^\n\r\u2028\u2029]+$/)) {
    return null;
  }
  return Buffer.from(body, "base64");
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
 *   3. Persist skills.forceLoaded to prompt-config.json (so the pack sticks)
 *   4. Tag the agent (category from template, or domain fallback)
 *   5. Install the pack's bundled skill bodies into <workspace>/skills/
 *   6. Overwrite the avatar with the pack's bytes
 *   7. Install the pack's welcome-pek.md (first-meeting instructions)
 *   8. Install example-prompts.md (chat-home starters) from spec or pack
 *
 * Who the operator is reaches every non-sandboxed agent from the operator's
 * own contact card, in its prompt, so nothing about the owner is seeded here.
 *
 * No self-onboarding gate is seeded: agents are BORN CONFIGURED. The forge
 * conducts onboarding up-front (gathers the essentials from the operator and
 * writes them into ROLE.md / KNOWLEDGE/ / memory before handover) and then
 * confirms the agent works -- see the create-agent / sandboxed-agent skills.
 * (ONBOARDING.md used to be written here for sandboxed agents. A sandboxed
 * agent never reads one now and has no `onboarding_complete` to clear it
 * (operator ruling, 2026-10-20): its owner sets it up.)
 *
 * Extracted from `agent.forge.commit` so EVERY creation path (the Forge UI,
 * the conversational create-agent worker flow, and the live-synthesis hook)
 * runs the same layering -- no path can mint a blank shell. See
 * private-repo/1p/plans/agent-forge-v2/PLAN.md §4.
 *
 * Every step is individually try/caught and best-effort: a failure in one
 * (e.g. avatar decode) must not abort the others. The agent already exists by
 * the time this runs.
 */
export async function applyPackToAgent(params: ApplyPackToAgentParams): Promise<ApplyPackResult> {
  const { workspaceDir, newAgentId, draft, packSkillsDir, logger, refreshSkillIndex } = params;
  const installedSkills: string[] = [];

  // Re-derive the identity scalars from the draft so this helper is
  // self-contained -- callers don't have to thread trimmed copies through.
  const name = (draft.name ?? "").trim();
  const title = (draft.title ?? "").trim();
  const description = (draft.description ?? "").trim();
  const roleBody = (draft.roleBody ?? "").trim();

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
    // A chosen profile's own role (the coding profile's) stands in when the
    // creator wrote none, ahead of the thin one.
    const profileRole = roleBody ? undefined : profileRoleText(draft.profile);
    const roleDefinition =
      roleBody ||
      (profileRole ? `\n${profileRole.trim()}\n` : "") ||
      ["", "# Role", "", description || `A ${(draft.domain ?? "general").trim() || "general"} specialist.`, ""].join(
        "\n",
      );
    const fullRole = `${identityHeader}${roleDefinition}`;
    await fs.writeFile(nodePath.join(workspaceDir, "ROLE.md"), fullRole + "\n", "utf-8");
  } catch (err) {
    logger.warn(`[forge.commit] failed to write ROLE.md for ${newAgentId}: ${textFromUnknown(err)}`);
  }

  // 2) Write KNOWLEDGE/ files (sandbox packs ship with a seed corpus).
  //    Paths are relative to the workspace ("KNOWLEDGE/foo.md"). Only
  //    UTF-8 text for v1; binary assets go through the Files UI later.
  const knowledge = Array.isArray(draft.knowledge) ? draft.knowledge : [];
  for (const file of knowledge) {
    if (!file?.path || typeof file.path !== "string") {
      continue;
    }
    if (typeof file.content !== "string") {
      continue;
    }
    // Defensive: refuse absolute or parent-dir-escaping paths
    const rel = file.path.replace(/^[/\\]+/, "");
    if (rel.includes("..")) {
      continue;
    }
    const absPath = nodePath.join(workspaceDir, rel);
    try {
      await fs.mkdir(nodePath.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, file.content, "utf-8");
    } catch (err) {
      logger.warn(`[forge.commit] failed to write ${rel} for ${newAgentId}: ${textFromUnknown(err)}`);
    }
  }

  // 3) Persist skills.forceLoaded to prompt-config.json. Without this,
  //    non-sandbox workers get the role-default force-load (based on
  //    agent id match in ROLE_FORCE_DEFAULTS) -- but a newly-forged
  //    agent has a unique id so the defaults wouldn't apply. Writing
  //    the list explicitly makes pack-shipped skill sets stick.
  const forceLoaded = Array.isArray(draft.skills?.forceLoaded)
    ? draft.skills.forceLoaded.map(String).filter(Boolean)
    : [];
  const hinted = Array.isArray(draft.skills?.hinted) ? draft.skills.hinted.map(String).filter(Boolean) : [];
  try {
    const {
      readPromptConfig,
      writePromptConfig,
      getDefaultConfig,
      inferPromptConfigRoleHint,
      buildForgedSkillsConfig,
    } = await import("../prompt-config/config.js");
    const existing = await readPromptConfig(workspaceDir);
    const base =
      existing ?? getDefaultConfig(inferPromptConfigRoleHint({ agentId: newAgentId, sandbox: !!draft.sandbox }));
    // The worker kind is the one the new agent's id or the pack's declared
    // domain names, never words in its title or description.
    const mergedSkillsConfig = buildForgedSkillsConfig({
      agentId: newAgentId,
      domain: draft.domain,
      sandbox: !!draft.sandbox,
      forceLoaded,
      hinted,
      profile: draft.profile,
    });
    await writePromptConfig(workspaceDir, {
      ...base,
      skills: mergedSkillsConfig,
    });
  } catch (err) {
    logger.warn(`[forge.commit] failed to persist skills for ${newAgentId}: ${textFromUnknown(err)}`);
  }

  // 4) Tag the new agent. Fresh installs only seed Management +
  //    System tags; without this the forged agent would land in the
  //    UI untagged and orphaned from the category sort. Precedence:
  //      - sandbox? → "Customer Facing"
  //      - template's `category` (from the source pack) → that name
  //      - otherwise → title-case domain, or "Custom"
  try {
    const { setAgentTags } = await import("../tags/store.js");
    const tags: string[] = [];
    if (draft.sandbox) {
      tags.push("Customer Facing");
    }
    let categoryTag: string | null = null;
    if (draft.sourceTemplateId) {
      try {
        const { getTemplate } = await import("../template-registry.js");
        const tmpl = await getTemplate(draft.sourceTemplateId);
        const cat = tmpl?.category?.trim();
        if (cat) {
          categoryTag = cat;
        }
      } catch {
        // fall through to domain-based fallback
      }
    }
    if (!categoryTag) {
      const domain = (draft.domain ?? "").trim();
      categoryTag = domain ? domain.charAt(0).toUpperCase() + domain.slice(1) : "Custom";
    }
    if (!tags.includes(categoryTag)) {
      tags.push(categoryTag);
    }
    if (tags.length > 0) {
      setAgentTags(newAgentId, tags);
    }
  } catch (err) {
    logger.warn(`[forge.commit] failed to tag ${newAgentId}: ${textFromUnknown(err)}`);
  }

  // 5) Install the pack's bundled skills into the new agent's OWN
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
      const packSkillSlugs = await listPackSkillSlugs(packSkillsDir);
      for (const slug of packSkillSlugs) {
        const src = nodePath.join(packSkillsDir, slug);
        const dest = nodePath.join(agentSkillsDir, slug);
        try {
          await fs.access(dest);
          continue; // already present -- leave operator edits alone
        } catch {
          /* not installed yet */
        }
        try {
          const realSource = await fs.realpath(src);
          await withPinnedFolder(nodePath.dirname(realSource), (from) =>
            withPinnedFolder(
              agentSkillsDir,
              (into) =>
                copyPinnedTree(
                  { pin: from, name: nodePath.basename(realSource) },
                  { pin: into, segments: [slug] },
                  { folderOnly: true },
                ),
              workspaceDir,
            ),
          );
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
            const skillStat = await fs.lstat(destSkillMd);
            if (!skillStat.isFile()) {
              installedSkills.push(slug);
              continue;
            }
            const raw = await fs.readFile(destSkillMd, "utf-8");
            // Match the first `name:` line inside the leading
            // frontmatter block (between the first two --- markers).
            const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
            if (fmMatch) {
              const fm = fmMatch[1];
              const nameLine = /^name:\s*(.*)$/m.exec(fm);
              const currentName = nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, "") : null;
              if (currentName !== slug) {
                const newFm = nameLine ? fm.replace(/^name:\s*.*$/m, `name: ${slug}`) : `name: ${slug}\n${fm}`;
                const rewritten = raw.replace(fmMatch[0], `---\n${newFm}\n---`);
                await fs.writeFile(destSkillMd, rewritten, "utf-8");
                logger.info(`[forge.commit] normalised SKILL.md name for ${slug} (was: ${currentName ?? "(none)"})`);
              }
            }
          } catch (err) {
            logger.warn(`[forge.commit] failed to normalise skill frontmatter for ${slug}: ${textFromUnknown(err)}`);
          }
          installedSkills.push(slug);
        } catch (err) {
          logger.warn(`[forge.commit] failed to install skill ${slug} for ${newAgentId}: ${textFromUnknown(err)}`);
        }
      }
      if (installedSkills.length > 0) {
        logger.info(
          `[forge.commit] installed ${installedSkills.length} pack skill(s) for ${newAgentId}: ${installedSkills.join(", ")}`,
        );
        // Refresh the search index so the UI sees the new skills on
        // the next skills.status call, without needing a restart.
        try {
          await refreshSkillIndex(logger);
        } catch (err) {
          logger.warn(`[forge.commit] failed to refresh skill index: ${textFromUnknown(err)}`);
        }
      }
    } catch (err) {
      logger.warn(`[forge.commit] pack skill install failed for ${newAgentId}: ${textFromUnknown(err)}`);
    }
  }

  // 6) The pack's picture on the agent's contact card, over the domain
  //    fallback `agent_create` put there, re-encoded
  //    (`flowdown/runtime/agent-card-picture.ts`). The platform's choice, so
  //    it never replaces a picture the operator chose, and a picture that does
  //    not decode leaves the fallback in place.
  if (draft.avatarDataUrl) {
    try {
      const source = decodePackAvatarDataUrl(draft.avatarDataUrl);
      if (source) {
        const image = await normaliseAvatarImage(source);
        const placed = image.ok
          ? await setAgentCardPicture({
              agentId: newAgentId,
              bytes: image.webp,
              source: "platform",
              digest: agentPictureDigest(source),
              unlessOperator: true,
            })
          : null;
        if (!placed?.ok && placed?.error !== "kept_operator") {
          logger.warn(`[forge.commit] the pack's avatar for ${newAgentId} is not a usable picture; kept the default`);
        }
      }
    } catch (err) {
      logger.warn(`[forge.commit] failed to set avatar for ${newAgentId}: ${textFromUnknown(err)}`);
    }
  }

  // 7) Install the pack's welcome-pek.md (first-meeting instructions) into the
  //    agent's workspace. Packs ship welcome-pek.md at the pack ROOT -- a sibling
  //    of skills/ -- so it lives at dirname(packSkillsDir) for BOTH bundled and
  //    synthesised packs (materialisePack returns <root>/skills for each). When
  //    present, the create flow surfaces a "first meeting" link; clicking it
  //    lands on /chat/agent/<id>/aa/welcome, whose hidden kickoff tells the agent
  //    to read welcome-pek.md and run its onboarding chat. Manual /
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
      logger.warn(`[forge.commit] failed to install welcome-pek.md for ${newAgentId}: ${textFromUnknown(err)}`);
    }
  }

  // 8) Install example-prompts.md (the chat-home starter prompts shown under the
  //    composer on a new chat). Two sources, spec wins: an explicit
  //    draft.examplePrompts array (agent-composed on the craft/conversational
  //    paths) is written verbatim (one prompt per blank-line paragraph, the
  //    format resolveExamplePrompts parses); otherwise a pack-shipped
  //    example-prompts.md at the pack ROOT is copied (sibling of skills/, same
  //    as welcome-pek.md -- works for bundled + synthesised). When neither
  //    exists the agent falls back at runtime to main's default-example-prompts.md.
  let examplePromptsWritten = false;
  try {
    const promptsDest = nodePath.join(workspaceDir, "example-prompts.md");
    const specPrompts = Array.isArray(draft.examplePrompts)
      ? draft.examplePrompts.map((p) => (p ?? "").trim()).filter(Boolean)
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
    logger.warn(`[forge.commit] failed to install example-prompts.md for ${newAgentId}: ${textFromUnknown(err)}`);
  }

  return {
    forceLoaded,
    hinted,
    knowledgeWritten: knowledge.length,
    installedSkills,
    welcomeMeeting,
    examplePromptsWritten,
  };
}
