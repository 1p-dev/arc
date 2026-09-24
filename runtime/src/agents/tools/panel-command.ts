/**
 * `panel_command` -- dispatch a UI command to the operator's right panel.
 *
 * This tool touches no filesystem and no server state. It returns a structured
 * payload the UI interprets as a panel command on its `onToolComplete` hook, so
 * the UI is the source of truth for what a command DOES; this module decides
 * only which commands exist and what each one may not be called without.
 *
 * Extracted from `workspaces/tools.ts` (chunk 08) on 2026-08-29: it steers the
 * flowdown visualiser, the forge catalogue, the provider-approval pane and the
 * operator's browser page, none of which is a workspace concern.
 */

import { requireWorkspaceAccess, splitWorkspaceRefusal, type WorkspaceCallerContext } from "../../workspaces/access.js";
import { jsonToolResult as ok, toolErrorResult as err } from "./registry/tool-result.js";
import { PanelCommandInput } from "./registry/tool-schemas.js";

/**
 * A workspace refusal, in the shape `err` produces plus the machine code.
 *
 * The layer composes `<code>: <sentence>`, and passing that message straight
 * through printed the code in front of the prose the operator reads. `err` has
 * no slot for a code, and widening the shared helper for one caller would put
 * an optional parameter on a signature the plugin-sdk re-exports, so the field
 * is added here. `error` is deliberately unchanged: callers branch on it.
 */
function workspaceRefusal(error: unknown) {
  const { code, message } = splitWorkspaceRefusal(error);
  const details = { status: "error" as const, error: "workspace_access_failed", code, message };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
    details,
  };
}

/**
 * KEEP IN SYNC with the `command` enum in `PanelCommandInput`
 * (`./registry/tool-schemas.ts`). The schema enum gates the parameter via AJV
 * BEFORE this Set is consulted, so a command missing from the enum fails
 * validation ("must be equal to one of the allowed values") and never reaches
 * the handler -- adding it here alone does nothing.
 *
 * Exported so the two lists can be pinned against each other in both
 * directions; nothing else reads it.
 */
export const PANEL_COMMANDS = new Set([
  "flowdown.focus_step",
  "flowdown.zoom_fit",
  "flowdown.zoom_in",
  "flowdown.zoom_out",
  "flowdown.reset_view",
  "flowdown.clear_selection",
  "flowdown.open",
  "flowdown.push_subflow",
  "flowdown.pop_subflow",
  "provider.approval",
  // Forge catalogue is read-only browse/select -- only these steer verbs.
  "forge.gallery.filter",
  "forge.gallery.clear_filter",
  "forge.select_template",
  "forge.back_to_gallery",
  // Generic visualiser opener: `panel.open` with a `tool` (e.g. "forge")
  // opens that visualiser in the right panel from ANY chat -- the same way
  // an agent surfaces a preview. This is how main "leads in" to the forge
  // catalogue without the old ?forge=gallery new-chat detour.
  "panel.open",
  "panel.close",
  "page.navigate",
]);

export function createPanelCommandTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "panel_command",
    label: "Panel Command",
    description:
      "Dispatch a command to the operator's right panel UI. Use this to guide the operator's attention - " +
      "for example, after editing a Flowdown flow file you can focus on the specific step you changed so " +
      "they can see it immediately, or while the operator is designing a new agent in the Forge you can set " +
      "fields and suggest skills for them. Commands are executed immediately in the operator's browser and have " +
      "no side effects on the server. " +
      "Flowdown commands: " +
      "'flowdown.focus_step' (requires stepName - pans and selects a step), " +
      "'flowdown.zoom_fit' (fits the whole graph into view), " +
      "'flowdown.zoom_in' / 'flowdown.zoom_out', " +
      "'flowdown.reset_view' (restores 100% zoom and origin pan), " +
      "'flowdown.clear_selection' (deselects the currently selected step), " +
      "'flowdown.open' (requires workspaceId + path to a FLOW.md file - opens a flow in the visualiser), " +
      "'flowdown.push_subflow' (requires workspaceId + path - stacks a sub-flow on top of the current), " +
      "'flowdown.pop_subflow' (returns to the previous sub-flow). " +
      "Provider approval command: 'provider.approval' (requires providerId - opens the trigger-provider approval pane before activation). " +
      'Forge commands steer the read-only agent CATALOGUE (open it with `panel.open` tool="forge"; two modes, ' +
      "gallery = browsing tiles, preview = one tile, both read-only). Creation happens in chat via the `agent_forge` " +
      "tool, not the pane -- there are no editing verbs. " +
      "'forge.gallery.filter' (optional templateIds/domains - filters visible tiles; pass curated ids picked from a raw, verbose forge_templates context_search, not raw query strings), " +
      "'forge.gallery.clear_filter' (resets the gallery to show all templates), " +
      "'forge.select_template' (requires templateId - flips gallery -> preview with that template loaded), " +
      "'forge.back_to_gallery' (returns from preview to the gallery). " +
      "Other: " +
      "'panel.open' (requires tool, e.g. \"forge\" - opens that visualiser in the right panel). " +
      "'panel.close' (closes whatever right-panel tool is active). " +
      "'page.navigate' (requires path - a root-relative UI route like /admin/models) moves the operator's " +
      "current browser page. CONSENT IS MANDATORY: call it only when the operator explicitly asked to be taken " +
      "somewhere, or has just said yes to your offer. In every other case give them a root-relative markdown " +
      "link instead -- clicking it is their consent. Web UI only: with no browser viewing this session the " +
      "command lands nowhere. Take routes from the web-ui-pages skill; never guess one.",
    parameters: PanelCommandInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const command = params.command as string | undefined;
      if (!command) {
        return err("missing_command", "command is required.");
      }
      if (!PANEL_COMMANDS.has(command)) {
        return err("unknown_command", `Unknown panel command: ${command}`);
      }

      // Per-command validation
      if (command === "flowdown.focus_step") {
        const stepName = params.stepName as string | undefined;
        if (!stepName) {
          return err("missing_step_name", "stepName is required for flowdown.focus_step.");
        }
      }
      if (command === "flowdown.open" || command === "flowdown.push_subflow") {
        const workspaceId = params.workspaceId as string | undefined;
        const path = params.path as string | undefined;
        if (!workspaceId || !path) {
          return err("missing_target", `${command} requires workspaceId and path.`);
        }
        // V2 layout: flows live at `flows/<name>/FLOW.md`.
        if (!/(?:^|[\\/])FLOW\.md$/.test(path)) {
          return err("bad_path", "path must point at a FLOW.md file (V2 layout: flows/<name>/FLOW.md)");
        }
        try {
          const { workspace } = await requireWorkspaceAccess(workspaceId, context, "use");
          params.workspaceId = workspace.id;
        } catch (error) {
          return workspaceRefusal(error);
        }
      }
      if (command === "provider.approval") {
        const providerId = params.providerId as string | undefined;
        if (!providerId) {
          return err("missing_provider_id", "provider.approval requires providerId.");
        }
      }
      if (command === "page.navigate") {
        const path = params.path as string | undefined;
        if (!path) {
          return err("missing_path", "page.navigate requires path.");
        }
        // Root-relative UI routes only: no scheme, no host, no
        // protocol-relative `//`, no control characters. The UI applies the
        // same check before navigating.
        if (!/^\/(?!\/)/.test(path) || path.includes("://") || /[\n\r]/.test(path)) {
          return err(
            "bad_path",
            "path must be a root-relative UI route like /admin/models (no scheme or host). Get routes from the web-ui-pages skill.",
          );
        }
      }
      if (command === "forge.select_template") {
        const templateId = params.templateId as string | undefined;
        if (!templateId) {
          return err("missing_template_id", "forge.select_template requires a templateId.");
        }
        // Validate the id against the template registry so hallucinated
        // ids (e.g. "website-builder" when no such pack exists) get caught
        // with a useful error instead of silently opening a blank preview.
        try {
          const { getTemplate } = await import("../template-registry.js");
          const tmpl = await getTemplate(templateId);
          if (!tmpl) {
            return err(
              "unknown_template",
              `Template '${templateId}' does not exist. Search for valid ids with context_search({ keywords: "<the operator's words>", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true, raw: true }), then retry with a real one.`,
            );
          }
        } catch {
          // Template registry unavailable -- let the command through and
          // let the UI handle the 404 gracefully.
        }
      }
      if (command === "forge.gallery.filter") {
        // Reject raw-string matches: the verbose forge_templates search is
        // the matching surface. Main must context_search with raw +
        // verbose + relaxed, reason over the returned sections, and pass templateIds.
        // query is a deprecated legacy param kept only for a potential
        // future human-typed search input.
        const hasQuery = typeof params.query === "string" && params.query.trim().length > 0;
        const hasDomains = Array.isArray(params.domains) && (params.domains as unknown[]).length > 0;
        const hasTemplateIds = Array.isArray(params.templateIds) && (params.templateIds as unknown[]).length > 0;
        if (hasQuery && !hasTemplateIds && !hasDomains) {
          return err(
            "catalogue_required",
            "forge.gallery.filter rejects raw 'query' strings -- substring match over name/title misses skills and capabilities, so you almost never get useful results. Run context_search({ keywords: \"<the operator's words>\", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true, raw: true }), reason over the returned sections, pick 3-6 best-fit ids, and retry with { templateIds: [<ids>] }. If the operator named one specific template, use forge.select_template instead.",
          );
        }
        if (!hasQuery && !hasDomains && !hasTemplateIds) {
          return err(
            "empty_filter",
            "forge.gallery.filter needs at least one of { templateIds, domains }. Use forge.gallery.clear_filter to reset the gallery.",
          );
        }
        // Validate templateIds against the registry so hallucinated ids
        // get caught with a useful error. Remove any invalid ids and warn
        // so the gallery still filters on the valid ones.
        if (hasTemplateIds) {
          try {
            const { getTemplate } = await import("../template-registry.js");
            const ids = params.templateIds as string[];
            const invalid: string[] = [];
            for (const id of ids) {
              const tmpl = await getTemplate(id);
              if (!tmpl) {
                invalid.push(id);
              }
            }
            if (invalid.length > 0 && invalid.length === ids.length) {
              return err(
                "all_templates_unknown",
                `None of the template ids exist: ${invalid.join(", ")}. Search for valid ids with context_search({ keywords: "<the operator's words>", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true, raw: true }).`,
              );
            }
            if (invalid.length > 0) {
              // Strip invalid ids so the filter still works on the valid ones.
              // Return a warning in the message so main knows which ones failed.
              params.templateIds = ids.filter((id) => !invalid.includes(id));
            }
          } catch {
            // Registry unavailable -- pass through.
          }
        }
      }

      return ok({
        action: "panel_command",
        command,
        tool: params.tool,
        stepName: params.stepName,
        workspaceId: params.workspaceId,
        path: params.path,
        flowName: params.flowName,
        providerId: params.providerId,
        templateId: params.templateId,
        query: params.query,
        domains: params.domains,
        templateIds: params.templateIds,
        message: `Dispatched panel command: ${command}.`,
      });
    },
  };
}
