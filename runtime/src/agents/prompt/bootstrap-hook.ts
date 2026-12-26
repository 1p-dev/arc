// Moved out of `plugin/src/hooks/agent-bootstrap.ts` by plugin-migration chunk 22, body verbatim.
import * as fs from "fs/promises";
import * as nodePath from "path";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import {
  FORCE_DISABLED_FILES,
  STANDARD_BOOTSTRAP_FILES,
  getEnabledCustomFiles,
  getPromptConfigCached,
  isBootstrapFileEnabled,
  isSelfOnboardingPlaybook,
  resolveWorkspaceCustomBootstrapPath,
} from "../prompt-config/config.js";
import { rendersInstructionHierarchy } from "../prompt-config/instruction-files.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { withholdsMemoryNotes } from "./operator-section.js";

/**
 * Filter and inject bootstrap files based on each agent's prompt config.
 *
 *   - drops files Player One flagged as missing on disk
 *   - drops the force-disabled list (SOUL.md / IDENTITY.md / TOOLS.md —
 *     plugin owns these via the custom-mode prompt builder, Player One's
 *     built-in renderer should not see them)
 *   - drops standard files (AGENTS.md, ROLE.md, MEMORY.md, etc.) when the
 *     per-agent prompt-config toggle is off
 *   - keeps MEMORY.md to the chats `withholdsMemoryNotes` gives it to
 *   - injects enabled custom files from the workspace, plus ROLE.md when
 *     the config has it enabled (ROLE.md is NOT a standard Player One
 *     bootstrap file so it needs explicit injection here)
 *
 * Deduplicates by absolute path because Player One evaluates the plugin
 * twice (hooks context + runtime context) and this hook fires once per
 * eval — without dedup the same custom file is appended on each call.
 */
export function installAgentBootstrapHook(api: PlayerOnePluginApi): void {
  api.registerHook(
    "agent:bootstrap",
    async (event: any) => {
      const ctx = event.context;
      if (!ctx?.workspaceDir || !ctx?.agentId) {
        return;
      }

      const config = await getPromptConfigCached(ctx.workspaceDir, resolveRoleHint(ctx.agentId));
      // Agents that get the site -> project -> agent instruction hierarchy have
      // their AGENTS.md rendered by the prompt builder, in that order. Sandbox
      // and engram agents skip the hierarchy and keep AGENTS.md here, which is
      // the only instruction file they ever see. Shared predicate so the two
      // call sites cannot disagree -- see instruction-files.ts.
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
      const jailed = isAgentJailed(ctx.agentId, { sessionKey });
      // The prompt builder's own rule, so the two cannot disagree about which chats get the file.
      const omitMemoryFile = withholdsMemoryNotes({
        agentId: ctx.agentId,
        sessionKey,
        telephonyTurn: ctx.telephonyTurn === true ? true : undefined,
        senderIsOwner: typeof ctx.senderIsOwner === "boolean" ? ctx.senderIsOwner : undefined,
      });
      const rendersHierarchy = rendersInstructionHierarchy({
        agentId: ctx.agentId,
        sandboxed: jailed,
      });

      // Filter bootstrap files: remove missing files and apply config toggles
      ctx.bootstrapFiles = (ctx.bootstrapFiles ?? []).filter((f: any) => {
        // Never include files that don't exist on disk
        if (f.missing) {
          return false;
        }
        const name = typeof f.name === "string" ? f.name : "";
        if (omitMemoryFile && /^memory\.md$/i.test(name)) {
          return false;
        }
        // The prompt builder renders AGENTS.md alongside ALL-AGENTS.md and
        // PROJECT-AGENTS.md so the three keep their locked order. Leaving it
        // here would inject it a second time under the native renderer.
        if (name === "AGENTS.md" && rendersHierarchy) {
          return false;
        }
        // Force-disabled files are always stripped, regardless of config
        if (FORCE_DISABLED_FILES.includes(name)) {
          return false;
        }
        // A jailed agent never onboards itself (operator ruling, 2026-10-20):
        // it has no `onboarding_complete`, so a playbook here could never be
        // finished, and the person it would interview is a public visitor.
        if (jailed && isSelfOnboardingPlaybook(name)) {
          return false;
        }
        if ((STANDARD_BOOTSTRAP_FILES as readonly string[]).includes(name)) {
          return isBootstrapFileEnabled(config, name);
        }
        return true; // Non-standard files pass through
      });

      // Inject enabled custom files from workspace.
      // Deduplicate by absolute path -- Player One evaluates the plugin twice
      // (hooks context + runtime context), so this hook can fire twice per
      // bootstrap call.  Without dedup the same custom file gets appended
      // on each invocation.
      const existingPaths = new Set(
        (ctx.bootstrapFiles as any[]).map((f: any) => (typeof f.path === "string" ? f.path : "")),
      );

      // ROLE.md is not a standard Player One bootstrap file, so we inject it
      // as a custom file when the config has it enabled.
      const customPaths = getEnabledCustomFiles(config);
      if (isBootstrapFileEnabled(config, "ROLE.md")) {
        customPaths.unshift("ROLE.md");
      }

      for (const customPath of customPaths) {
        const customBase = nodePath.basename(customPath.replace(/\\/g, "/"));
        if (jailed && isSelfOnboardingPlaybook(customBase)) {
          continue;
        }
        if (omitMemoryFile && /^memory\.md$/i.test(customBase)) {
          continue;
        }
        try {
          const absPath = await resolveWorkspaceCustomBootstrapPath(ctx.workspaceDir, customPath);
          if (!absPath || existingPaths.has(absPath)) {
            continue;
          } // Outside workspace, missing, or already present
          const content = await fs.readFile(absPath, "utf-8");
          ctx.bootstrapFiles.push({
            name: nodePath.basename(customPath),
            path: absPath,
            content,
            missing: false,
          });
          existingPaths.add(absPath);
        } catch {
          // Skip missing custom files silently
        }
      }
    },
    {
      name: "team-orchestration.prompt-config.bootstrap",
      description: "Filter and inject bootstrap files based on per-agent prompt config",
    },
  );
}
