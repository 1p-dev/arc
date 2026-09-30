import {
  listAgentIds,
  resolveAgentConfig,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { installSkillFromClawHub, updateSkillsFromClawHub } from "../../agents/skills-clawhub.js";
import { installSkill } from "../../agents/skills-install.js";
import { buildWorkspaceSkillStatus } from "../../agents/skills-status.js";
import { loadWorkspaceSkillEntries, type SkillEntry } from "../../agents/skills.js";
import { listUnresolvedDeclaredSkills } from "../../agents/skills/declared-status.js";
import { listAgentWorkspaceDirs } from "../../agents/workspace-dirs.js";
import type { EasyConfig } from "../../config/config.js";
import {
  isConfigWriteConflictError,
  loadConfig,
  readConfigFileSnapshotForWrite,
  writeConfigFile,
} from "../../config/config.js";
import { getRemoteSkillEligibility } from "../../infra/skills-remote.js";
import { resolveProjectSkillLibraryRoot } from "../../projects/skills-store.js";
import { getProject } from "../../projects/store.js";
import { PASSTHROUGH_AGENT_ID } from "../../projects/types.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateSkillsBinsParams,
  validateSkillsInstallParams,
  validateSkillsStatusParams,
  validateSkillsUpdateParams,
} from "../protocol/index.js";
import { CONFIG_WRITE_CONFLICT_MESSAGE } from "./config-write-conflict.js";
import type { GatewayRequestHandlers } from "./types.js";

// What this writer calls itself in the `Config overwrite:` journal line. Typed
// RPC paths read `writer=unlabelled` until #664, so an unexpected config change
// could be attributed only by log adjacency -- which has now named the wrong
// code three times.
const SKILLS_UPDATE_WRITER_LABEL = "gateway/skills.update";

export function formatSkillStatusEntryForWire(
  entry: ReturnType<typeof buildWorkspaceSkillStatus>["skills"][number],
  projectId?: string,
) {
  const { requirements: _requirements, configChecks: _configChecks, ...rest } = entry;
  if (entry.source !== "easy-project") {
    return rest;
  }
  const { baseDir: _baseDir, filePath: _filePath, ...projectEntry } = rest;
  return {
    ...projectEntry,
    ...(projectId ? { projectId, library: "skills" as const } : {}),
  };
}

function collectSkillBins(entries: SkillEntry[]): string[] {
  const bins = new Set<string>();
  for (const entry of entries) {
    const required = entry.metadata?.requires?.bins ?? [];
    const anyBins = entry.metadata?.requires?.anyBins ?? [];
    const install = entry.metadata?.install ?? [];
    for (const bin of required) {
      const trimmed = bin.trim();
      if (trimmed) {
        bins.add(trimmed);
      }
    }
    for (const bin of anyBins) {
      const trimmed = bin.trim();
      if (trimmed) {
        bins.add(trimmed);
      }
    }
    for (const spec of install) {
      const specBins = spec?.bins ?? [];
      for (const bin of specBins) {
        const trimmed = bin.trim();
        if (trimmed) {
          bins.add(trimmed);
        }
      }
    }
  }
  return [...bins].toSorted();
}

export const skillsHandlers: GatewayRequestHandlers = {
  "skills.status": async ({ params, respond }) => {
    if (!validateSkillsStatusParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.status params: ${formatValidationErrors(validateSkillsStatusParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentIdRaw = typeof params?.agentId === "string" ? params.agentId.trim() : "";
    const agentId = agentIdRaw ? normalizeAgentId(agentIdRaw) : resolveDefaultAgentId(cfg);
    if (agentIdRaw) {
      const knownAgents = listAgentIds(cfg);
      if (!knownAgents.includes(agentId)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown agent id "${agentIdRaw}"`));
        return;
      }
    }
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    const projectId = typeof params?.projectId === "string" ? params.projectId.trim() : "";
    if (projectId && !getProject(projectId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown project id "${projectId}"`));
      return;
    }
    const projectSkillsDir =
      projectId && agentId !== PASSTHROUGH_AGENT_ID && resolveSandboxConfigForAgent(cfg, agentId).mode === "off"
        ? resolveProjectSkillLibraryRoot(projectId, "skills")
        : undefined;
    const report = buildWorkspaceSkillStatus(workspaceDir, {
      config: cfg,
      eligibility: { remote: getRemoteSkillEligibility() },
      projectSkillsDir,
    });
    // For one agent: the names it declares that resolve to nothing, which the
    // listing cannot show because it lists only what exists (#899). A failure
    // here leaves the field out rather than failing the listing.
    const unresolved = agentIdRaw
      ? await listUnresolvedDeclaredSkills({
          agentId,
          workspaceDir,
          agentSkills: resolveAgentConfig(cfg, agentId)?.skills,
          projectId: projectId || undefined,
        }).catch(() => undefined)
      : undefined;
    // Slim the wire response: the Control UI reads only each skill's `missing`
    // requirements, never the full `requirements` arrays or `configChecks`.
    // Dropping those two heavy per-skill fields cut this response materially
    // (it was the single largest frame on the new-chat page). The shared
    // builder still returns the full entries to the CLI / doctor in-process.
    const slim = {
      workspaceDir: report.workspaceDir,
      managedSkillsDir: report.managedSkillsDir,
      skills: report.skills.map((entry) => formatSkillStatusEntryForWire(entry, projectId)),
      ...(unresolved ? { unresolved } : {}),
    };
    respond(true, slim, undefined);
  },
  "skills.bins": ({ params, respond }) => {
    if (!validateSkillsBinsParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.bins params: ${formatValidationErrors(validateSkillsBinsParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const workspaceDirs = listAgentWorkspaceDirs(cfg);
    const bins = new Set<string>();
    for (const workspaceDir of workspaceDirs) {
      const entries = loadWorkspaceSkillEntries(workspaceDir, { config: cfg });
      for (const bin of collectSkillBins(entries)) {
        bins.add(bin);
      }
    }
    respond(true, { bins: [...bins].toSorted() }, undefined);
  },
  "skills.install": async ({ params, respond }) => {
    if (!validateSkillsInstallParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.install params: ${formatValidationErrors(validateSkillsInstallParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const workspaceDirRaw = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
    if (params && typeof params === "object" && "source" in params && params.source === "clawhub") {
      const p = params as {
        source: "clawhub";
        slug: string;
        version?: string;
        force?: boolean;
      };
      const result = await installSkillFromClawHub({
        workspaceDir: workspaceDirRaw,
        slug: p.slug,
        version: p.version,
        force: Boolean(p.force),
      });
      respond(
        result.ok,
        result.ok
          ? {
              ok: true,
              message: `Installed ${result.slug}@${result.version}`,
              stdout: "",
              stderr: "",
              code: 0,
              slug: result.slug,
              version: result.version,
              targetDir: result.targetDir,
            }
          : result,
        result.ok ? undefined : errorShape(ErrorCodes.UNAVAILABLE, result.error),
      );
      return;
    }
    const p = params as {
      name: string;
      installId: string;
      timeoutMs?: number;
    };
    const result = await installSkill({
      workspaceDir: workspaceDirRaw,
      skillName: p.name,
      installId: p.installId,
      timeoutMs: p.timeoutMs,
      config: cfg,
    });
    respond(result.ok, result, result.ok ? undefined : errorShape(ErrorCodes.UNAVAILABLE, result.message));
  },
  "skills.update": async ({ params, respond }) => {
    if (!validateSkillsUpdateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.update params: ${formatValidationErrors(validateSkillsUpdateParams.errors)}`,
        ),
      );
      return;
    }
    if (params && typeof params === "object" && "source" in params && params.source === "clawhub") {
      const p = params as {
        source: "clawhub";
        slug?: string;
        all?: boolean;
      };
      if (!p.slug && !p.all) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, 'clawhub skills.update requires "slug" or "all"'),
        );
        return;
      }
      if (p.slug && p.all) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, 'clawhub skills.update accepts either "slug" or "all", not both'),
        );
        return;
      }
      const cfg = loadConfig();
      const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
      const results = await updateSkillsFromClawHub({
        workspaceDir,
        slug: p.slug,
      });
      const errors = results.filter((result) => !result.ok);
      respond(
        errors.length === 0,
        {
          ok: errors.length === 0,
          skillKey: p.slug ?? "*",
          config: {
            source: "clawhub",
            results,
          },
        },
        errors.length === 0
          ? undefined
          : errorShape(ErrorCodes.UNAVAILABLE, errors.map((result) => result.error).join("; ")),
      );
      return;
    }
    const p = params as {
      skillKey: string;
      enabled?: boolean;
      apiKey?: string;
      env?: Record<string, string>;
    };
    // On a gateway `loadConfig()` returns the runtime snapshot, which is rebuilt
    // during boot and carries no read provenance -- so spreading it into a
    // candidate preserves nothing, and `writeConfigFile` refuses the result with
    // a concurrency message no concurrent writer earned (#664). Take the
    // baseline from the file itself, exactly as `agents.*` do.
    //
    // BEFORE the `loadConfig()` the candidate is built from, never after. A
    // baseline read afterwards would name a file state newer than the config the
    // candidate was derived from, so an edit that landed in between would be
    // overwritten by a write that believes it is current -- the
    // compare-and-swap turned off rather than satisfied. Taken first it can only
    // ever refuse too eagerly.
    const { writeOptions } = await readConfigFileSnapshotForWrite({
      writerLabel: SKILLS_UPDATE_WRITER_LABEL,
    });
    const cfg = loadConfig();
    const skills = cfg.skills ? { ...cfg.skills } : {};
    const entries = skills.entries ? { ...skills.entries } : {};
    const current = entries[p.skillKey] ? { ...entries[p.skillKey] } : {};
    if (typeof p.enabled === "boolean") {
      current.enabled = p.enabled;
    }
    if (typeof p.apiKey === "string") {
      const trimmed = normalizeSecretInput(p.apiKey);
      if (trimmed) {
        current.apiKey = trimmed;
      } else {
        delete current.apiKey;
      }
    }
    if (p.env && typeof p.env === "object") {
      const nextEnv = current.env ? { ...current.env } : {};
      for (const [key, value] of Object.entries(p.env)) {
        const trimmedKey = key.trim();
        if (!trimmedKey) {
          continue;
        }
        const trimmedVal = value.trim();
        if (!trimmedVal) {
          delete nextEnv[trimmedKey];
        } else {
          nextEnv[trimmedKey] = trimmedVal;
        }
      }
      current.env = nextEnv;
    }
    entries[p.skillKey] = current;
    skills.entries = entries;
    const nextConfig: EasyConfig = {
      ...cfg,
      skills,
    };
    try {
      await writeConfigFile(nextConfig, writeOptions);
    } catch (error) {
      // Before #664 there was no catch at all here, so a lost compare-and-swap
      // left the handler as a rejected promise rather than a typed error naming
      // a remedy. Only the conflict is absorbed; every other failure still
      // escapes exactly as it did.
      if (!isConfigWriteConflictError(error)) {
        throw error;
      }
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, CONFIG_WRITE_CONFLICT_MESSAGE));
      return;
    }
    respond(true, { ok: true, skillKey: p.skillKey, config: current }, undefined);
  },
};
