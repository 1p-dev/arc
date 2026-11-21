import * as fs from "fs/promises";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import type { HarnessCreator } from "../agent-harness/creation.js";
import { profileDefaultDomain } from "../agent-profiles/creation.js";
import { createAgentCreateTool } from "../registry/create.js";
import type { AgentSpec } from "./agent-spec.js";
import { applyPackToAgent, listPackSkillSlugs, type ApplyPackResult, type ForgeLogger } from "./apply-pack.js";
import { materialisePack, specPackSource, PackVerifyError } from "./pack-source.js";

/**
 * THE single agent-creation orchestrator. Every creation journey -- the Forge
 * UI (`agent.forge.commit`), the conversational `agent_forge` tool, template
 * creation, and live synthesis -- funnels through here, so the irreducible
 * setup (unique id -> base mint -> resolve the pack -> layer it) always runs
 * and no path can mint a blank/half-built shell.
 *
 * Extracted verbatim from the `agent.forge.commit` handler body
 * (private-repo/1p/plans/agent-forge-v2/sections/03-unified-creation.md, step 2). The handler now
 * just validates input shape, delegates here, and maps the outcome to its RPC
 * response.
 *
 * Returns a structured outcome rather than calling `respond`, so non-RPC
 * callers (the LLM tool) can use it too. Expected failures (validation, id
 * exhaustion, base-mint rejection) come back as `{ ok: false, ... }`; truly
 * unexpected errors throw and are the caller's to catch.
 */

export interface CreateAgentSuccess {
  ok: true;
  agentId: string;
  workspaceDir: string;
  applied: ApplyPackResult;
  /** For a chosen profile: what `agent_create` stored. */
  profiled?: Record<string, unknown>;
}

export interface CreateAgentFailure {
  ok: false;
  /** Machine code: `missing_fields` | `id_unavailable` | `create_failed` | `pack_verify_failed`. */
  error: string;
  /** For `create_failed`, the raw `agent_create` error payload to relay. */
  detail?: unknown;
  message?: string;
}

export type CreateAgentOutcome = CreateAgentSuccess | CreateAgentFailure;

export interface CreateAgentFromSpecCtx {
  logger: ForgeLogger;
  /**
   * Passed straight through to `applyPackToAgent`. Injected rather than
   * imported: only the plugin can say where its own bundled skill content
   * sits. See `ApplyPackToAgentParams.refreshSkillIndex`.
   */
  refreshSkillIndex: (logger: ForgeLogger) => Promise<unknown>;
  /** Project memberships for the agent and its workspace. */
  projectIds?: string[];
  /**
   * The `action` label put on the `emitAgentsUpdated` UI nudge fired once
   * every side-effect has settled. Defaults to `agent_created`; the forge
   * RPC passes `forge_commit` to preserve its existing event shape.
   */
  emitAction?: string;
  /**
   * When set, used as the FIRST id candidate (still suffixed `-2`/`-3` on
   * collision). The Forge UI omits it -- the id is derived from the friendly
   * name there -- while the template / conversational paths pass the
   * operator-chosen id so it is honoured.
   */
  preferredId?: string;
  /** Who creates: the operator on a page, or an agent in its turn, for a harness agent's gates. */
  creator?: HarnessCreator;
}

/**
 * Field-completeness policy lives with each ENTRY POINT, not here: the Forge
 * draft requires title+description+roleBody, `createFromTemplate` only needs an
 * id+name, and `agent_forge` has its own. The orchestrator's only hard floor is
 * "a unique id must be derivable" (below). So no field validation runs here.
 */

const slugify = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * The sandbox tag of the pack this spec draws from, or undefined for a
 * pack-less (craft / manual) spec. Bundled packs resolve via the template
 * registry; synthesised packs read the pack dir. The tag is AUTHORITATIVE for
 * the worker-vs-sandbox track decision -- see the guard in createAgentFromSpec
 * and private-repo/1p/plans/agent-forge-v2/sections/04-sandboxed-agent-track.md.
 */
async function resolvePackSandboxTag(spec: AgentSpec): Promise<boolean | undefined> {
  try {
    const src = spec.source;
    if (src?.kind === "synthesised") {
      const { loadPackFromDir } = await import("../template-registry.js");
      const t = await loadPackFromDir(src.dir);
      return t ? !!t.sandbox : undefined;
    }
    const id = spec.sourceTemplateId || (src?.kind === "bundled" ? src.id : "");
    if (id) {
      const { getTemplate } = await import("../template-registry.js");
      const t = await getTemplate(id);
      return t ? !!t.sandbox : undefined;
    }
  } catch {
    // If the pack can't be resolved here, the verify/materialise step below
    // fails loudly; don't block creation on the tag lookup itself.
  }
  return undefined;
}

/**
 * The search aliases the new agent's capability profile should carry:
 * explicit spec values win, otherwise the source pack's template.yaml
 * `searchKeywords`. Resolution mirrors resolvePackSandboxTag (bundled via
 * the template registry, synthesised via the pack dir); pack-less specs get
 * none. Never blocks creation -- aliases are routing sugar, not structure.
 */
async function resolveSearchKeywords(spec: AgentSpec): Promise<string[] | undefined> {
  if (Array.isArray(spec.searchKeywords) && spec.searchKeywords.length > 0) {
    return spec.searchKeywords;
  }
  try {
    const src = spec.source;
    if (src?.kind === "synthesised") {
      const { loadPackFromDir } = await import("../template-registry.js");
      const t = await loadPackFromDir(src.dir);
      return t?.searchKeywords;
    }
    const id = spec.sourceTemplateId || (src?.kind === "bundled" ? src.id : "");
    if (id) {
      const { getTemplate } = await import("../template-registry.js");
      const t = await getTemplate(id);
      return t?.searchKeywords;
    }
  } catch {
    // Alias lookup must never block creation.
  }
  return undefined;
}

export async function createAgentFromSpec(spec: AgentSpec, ctx: CreateAgentFromSpecCtx): Promise<CreateAgentOutcome> {
  const { logger } = ctx;

  const draftId = (spec.id ?? "").trim();
  const title = (spec.title ?? "").trim();
  const name = (spec.name ?? "").trim();
  const description = (spec.description ?? "").trim();

  // --- ID derivation + collision avoidance ---
  // Candidate order: explicit `preferredId` (template / conversational paths)
  // first, then the friendly-name slug ("Stella" -> `stella`), then the draft
  // id. The first free one wins; if taken, append -2 / -3 until unique.
  let existingIds = new Set<string>();
  try {
    const cfgPath = resolvePlayerOneConfigPath();
    // Compose the per-agent registration files into agents.list before reading
    // ids: in the default files-only storage mode the on-disk 1p.json
    // carries NO agents.list, so a raw read saw an empty registry and every
    // duplicate-named forge targeted the same slug instead of -2/-3 -- the
    // collision then only surfaced as agent_create's "already exists" refusal.
    const cfg = composeAgentsIntoConfig(JSON.parse(await fs.readFile(cfgPath, "utf-8")) as Record<string, any>);
    existingIds = new Set<string>((cfg.agents?.list ?? []).map((a: any) => a?.id).filter(Boolean));
  } catch {
    // If the config can't be read, fall through; agent_create fails loudly itself.
  }
  const candidates: string[] = [];
  const preferredSlug = ctx.preferredId ? slugify(ctx.preferredId) : "";
  const nameSlug = name ? slugify(name) : "";
  const draftSlug = slugify(draftId);
  if (preferredSlug) {
    candidates.push(preferredSlug);
  }
  if (nameSlug && nameSlug !== preferredSlug) {
    candidates.push(nameSlug);
  }
  if (draftSlug && draftSlug !== nameSlug && draftSlug !== preferredSlug) {
    candidates.push(draftSlug);
  }
  let id = "";
  for (const base of candidates) {
    if (!existingIds.has(base)) {
      id = base;
      break;
    }
    for (let n = 2; n < 20; n++) {
      const attempt = `${base}-${n}`;
      if (!existingIds.has(attempt)) {
        id = attempt;
        break;
      }
    }
    if (id) {
      break;
    }
  }
  if (!id) {
    return {
      ok: false,
      error: "id_unavailable",
      message: "Could not derive a unique agent id. Pick a different name.",
    };
  }

  // -1) The pack's sandbox tag is AUTHORITATIVE for the worker-vs-sandbox track.
  //     A sandbox-tagged (customer-facing) pack can only forge a jailed agent; an
  //     internal-worker pack can never be forged as sandboxed. This makes the two
  //     tracks structurally non-crossable from EVERY entrypoint (agent_forge tool,
  //     agent.forge.commit, createFromTemplate, live synthesis) -- a schema/prompt
  //     can't be trusted to hold the line. A pack-less craft/manual spec skips this
  //     (hand-built sandbox agents are allowed). See
  //     private-repo/1p/plans/agent-forge-v2/sections/04-sandboxed-agent-track.md.
  const packSandboxTag = await resolvePackSandboxTag(spec);
  const packLabel = spec.sourceTemplateId || (spec.source?.kind === "bundled" ? spec.source.id : "this pack");
  if (packSandboxTag === true && spec.sandbox === false) {
    return {
      ok: false,
      error: "sandbox_tag_conflict",
      message: `Pack '${packLabel}' is a customer-facing sandbox pack; it must be forged jailed (sandboxed), not as a non-sandboxed agent.`,
    };
  }
  if (packSandboxTag === false && spec.sandbox === true) {
    return {
      ok: false,
      error: "worker_pack_not_sandboxable",
      message: `Catalogue pack '${packLabel}' is an internal-worker template -- it can't be forged as a sandboxed customer-facing agent. Use a sandbox-tagged pack, or hand-build via the agent-sandboxed skill.`,
    };
  }
  if (packSandboxTag === true) {
    spec.sandbox = true;
  } // a sandbox-tagged pack always forges jailed

  // 0) Resolve + VERIFY the pack BEFORE minting. Untrusted packs (synthesised
  //    today, remote later) run the fail-closed security gate inside
  //    materialisePack; a failure refuses the forge cleanly RIGHT HERE -- no
  //    agent is created, so a rejected pack never leaves an orphan half-built
  //    shell. Bundled packs are trusted and just resolve to a path. The minted
  //    agent doesn't exist yet, so nothing depends on it.
  let packSkillsDir: string | undefined;
  try {
    packSkillsDir = await materialisePack(specPackSource(spec), logger);
  } catch (err) {
    if (err instanceof PackVerifyError) {
      return { ok: false, error: "pack_verify_failed", message: err.message, detail: err.detail };
    }
    throw err;
  }

  // 1) Create the agent via the standard tool path. Merge the pack's
  //    force-loaded and hinted skills into the agent-entry allow-list so the
  //    pack's real skill set reaches 1p.json (without this, agent_create
  //    falls back to its job-worker defaults). agent_create refuses a name that
  //    resolves nowhere; the pack's own skills are installed only after the
  //    agent exists, so they are named to it as pending.
  const tool = createAgentCreateTool({
    projectIds: ctx.projectIds,
    pendingSkills: await listPackSkillSlugs(packSkillsDir),
    ...(ctx.creator ? { creator: ctx.creator } : {}),
  });
  const draftForceLoaded = Array.isArray(spec.skills?.forceLoaded)
    ? spec.skills.forceLoaded.map(String).filter(Boolean)
    : [];
  const draftHinted = Array.isArray(spec.skills?.hinted) ? spec.skills.hinted.map(String).filter(Boolean) : [];
  const mergedSkills = [...new Set([...draftForceLoaded, ...draftHinted])];
  const createParams: Record<string, unknown> = {
    agentId: id,
    // `name` is the friendly label; fall back to the title so Player One's
    // required-name constraint is met when no friendly name was picked.
    name: name || title,
    title,
    // The spec's domain, else the one its chosen profile has of its own (the
    // coding profile's), else the forge's.
    domain: spec.domain ?? profileDefaultDomain(spec.profile) ?? (spec.sandbox ? "support" : "general"),
    description,
    strengths: description,
  };
  // Carry the pack's search aliases onto the agent's capability profile so
  // context_search routes to the forged agent by the same operator language
  // as its template ("vacation" finds the forged Travel Agent, not just the
  // pack it came from).
  const searchKeywords = await resolveSearchKeywords(spec);
  if (searchKeywords && searchKeywords.length > 0) {
    createParams.searchKeywords = searchKeywords;
  }
  if (mergedSkills.length > 0) {
    createParams.skills = mergedSkills;
  }
  if (spec.sandbox) {
    createParams.sandbox = true;
  }
  if (spec.owner) {
    createParams.ownerAgentId = spec.owner;
  }
  if (spec.emoji) {
    createParams.emoji = spec.emoji;
  }
  if (spec.profile !== undefined) {
    createParams.profile = spec.profile;
  }
  if (spec.toolOverrides !== undefined) {
    createParams.tools = spec.toolOverrides;
  }
  if (spec.harness !== undefined) {
    createParams.harness = spec.harness;
  }
  const createResult = await tool.execute("create-agent-from-spec", createParams);
  const createText = (createResult as any).content?.[0]?.text;
  let parsed: any = {};
  try {
    parsed = JSON.parse(createText ?? "{}");
  } catch {
    /* keep empty */
  }

  if (parsed.error || !parsed.created) {
    return { ok: false, error: "create_failed", detail: parsed };
  }

  const newAgentId = parsed.agentId as string;
  const workspaceDir = parsed.workspace as string;

  // 2) Layer the already-resolved (and, for untrusted packs, already-verified)
  //    pack onto the freshly-created agent.
  const applied = await applyPackToAgent({
    refreshSkillIndex: ctx.refreshSkillIndex,
    workspaceDir,
    newAgentId,
    draft: spec,
    packSkillsDir,
    logger,
  });

  // Nudge every UI client now that every side-effect (incl. the avatar
  // overwrite) has settled, so the fresh bytes are what the UI sees on first
  // paint. The config watcher also fires, but earlier -- before the avatar.
  try {
    emitAgentsUpdated({ action: ctx.emitAction ?? "agent_created", agentId: newAgentId });
  } catch {
    // Non-fatal.
  }

  const profiled =
    parsed.profile !== undefined
      ? Object.fromEntries(
          ["profile", "tools", "profileNotes"]
            .filter((key) => parsed[key] !== undefined)
            .map((key) => [key, parsed[key]]),
        )
      : undefined;
  return { ok: true, agentId: newAgentId, workspaceDir, applied, ...(profiled ? { profiled } : {}) };
}
