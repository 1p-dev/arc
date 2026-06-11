import * as fs from "fs/promises";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  FORCE_DISABLED_FILES,
  STANDARD_BOOTSTRAP_FILES,
  getEnabledCustomFiles,
  getPromptConfigCached,
  isBootstrapFileEnabled,
} from "../prompt-config.js";
import { resolveRoleHint } from "../role-resolvers.js";

/**
 * Filter and inject bootstrap files based on each agent's prompt config.
 *
 *   - drops files EasyClaw flagged as missing on disk
 *   - drops the force-disabled list (SOUL.md / IDENTITY.md / TOOLS.md —
 *     plugin owns these via the custom-mode prompt builder, EasyClaw's
 *     built-in renderer should not see them)
 *   - drops standard files (AGENTS.md, ROLE.md, USER.md, etc.) when the
 *     per-agent prompt-config toggle is off
 *   - injects enabled custom files from the workspace, plus ROLE.md when
 *     the config has it enabled (ROLE.md is NOT a standard EasyClaw
 *     bootstrap file so it needs explicit injection here)
 *
 * Deduplicates by absolute path because EasyClaw evaluates the plugin
 * twice (hooks context + gateway context) and this hook fires once per
 * eval — without dedup the same custom file is appended on each call.
 */
export function installAgentBootstrapHook(api: OpenClawPluginApi): void {
  api.registerHook(
    "agent:bootstrap",
    async (event: any) => {
      const ctx = event.context;
      if (!ctx?.workspaceDir || !ctx?.agentId) return;

      const config = await getPromptConfigCached(ctx.workspaceDir, resolveRoleHint(ctx.agentId));

      // Filter bootstrap files: remove missing files and apply config toggles
      ctx.bootstrapFiles = (ctx.bootstrapFiles ?? []).filter((f: any) => {
        // Never include files that don't exist on disk
        if (f.missing) return false;
        const name = typeof f.name === "string" ? f.name : "";
        // Force-disabled files are always stripped, regardless of config
        if ((FORCE_DISABLED_FILES as readonly string[]).includes(name)) return false;
        if ((STANDARD_BOOTSTRAP_FILES as readonly string[]).includes(name)) {
          return isBootstrapFileEnabled(config, name);
        }
        return true; // Non-standard files pass through
      });

      // Inject enabled custom files from workspace.
      // Deduplicate by absolute path -- EasyClaw evaluates the plugin twice
      // (hooks context + gateway context), so this hook can fire twice per
      // bootstrap call.  Without dedup the same custom file gets appended
      // on each invocation.
      const existingPaths = new Set(
        (ctx.bootstrapFiles as any[]).map((f: any) => typeof f.path === "string" ? f.path : ""),
      );

      // ROLE.md is not a standard EasyClaw bootstrap file, so we inject it
      // as a custom file when the config has it enabled.
      const customPaths = getEnabledCustomFiles(config);
      if (isBootstrapFileEnabled(config, "ROLE.md")) {
        customPaths.unshift("ROLE.md");
      }

      for (const customPath of customPaths) {
        try {
          const absPath = nodePath.join(ctx.workspaceDir, customPath);
          if (existingPaths.has(absPath)) continue; // Already present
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
    { name: "team-orchestration.prompt-config.bootstrap", description: "Filter and inject bootstrap files based on per-agent prompt config" },
  );
}
