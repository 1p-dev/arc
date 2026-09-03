/**
 * Tool: agent_profile_update — the sanctioned way to update an agent's
 * CAPABILITY PROFILE (the routing card the coordinator and context_search's
 * `agents` provider read: strengths, description, capabilities, antiPatterns,
 * searchKeywords). Identity and skills fields stay with
 * `site_admin(update_agent)`; per-agent tool policy stays with the operator's
 * Advanced > Tools surface (`agent.tools.set`). This tool never touches
 * openclaw.json.
 *
 * Merge semantics match the (fixed) `agent.profile.update` RPC: the existing
 * profile is spread first, only the fields you pass change, and the persisted
 * shape never carries the runtime-only `model` pin.
 *
 * `searchKeywordsFromTemplate` copies a gallery pack's `searchKeywords`
 * verbatim onto the agent — the mechanical half of the 0.3.56 label pass
 * (the agent decides WHICH pack an agent came from; this tool copies the
 * DATA so aliases are never hand-transcribed).
 *
 * Registered in TOOLS_PROVISIONING (owner tier, never sandbox-reachable).
 */

import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function err(code: string, message: string) {
  return jsonText({ updated: false, error: code, message });
}

const toStringArray = (v: unknown): string[] | undefined =>
  Array.isArray(v)
    ? v
        .map(String)
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

export function createAgentProfileUpdateTool() {
  return {
    name: "agent_profile_update",
    label: "Update Agent Profile",
    description:
      "Update an agent's capability profile -- the routing card that context_search's agents provider and the coordinator read. Fields: strengths, description, capabilities, antiPatterns, searchKeywords. Only the fields you pass change; everything else on the profile is preserved. `searchKeywordsFromTemplate: \"<pack id>\"` copies that gallery pack's search aliases onto the agent verbatim (use when an agent was forged from a pack before aliases existed -- pick the pack, let the tool copy the words). Identity and skills fields belong to site_admin(update_agent); tool policy is operator-managed in Agents > Advanced > Tools. Response includes the previous values of every field changed, for verification.",
    parameters: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string", description: "Id of the agent whose profile to update." },
        strengths: {
          type: "string",
          description: "1-2 sentence summary of what this agent excels at (the coordinator reads this to route work).",
        },
        description: { type: "string", description: "Free-text description of the agent." },
        capabilities: {
          type: "array",
          items: { type: "string" },
          description: "Capability list (replaces the current list).",
        },
        antiPatterns: {
          type: "array",
          items: { type: "string" },
          description: "What NOT to route to this agent (replaces the current list).",
        },
        searchKeywords: {
          type: "array",
          items: { type: "string" },
          description:
            "Index-time search aliases (operator-language synonyms) for capability routing; scored at weight 4 by context_search's agents provider. Replaces the current list. Mutually exclusive with searchKeywordsFromTemplate.",
        },
        searchKeywordsFromTemplate: {
          type: "string",
          description:
            'A gallery pack id (e.g. "travel-agent"): copy that pack\'s searchKeywords onto the agent verbatim. Mutually exclusive with searchKeywords.',
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown> = {}) {
      const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
      if (!agentId) {
        return err("invalid_agentId", "agentId is required");
      }
      if (agentId === ENGRAM_AGENT_ID) {
        return err("protected_system_agent", "Engram's system profile is fixed.");
      }

      const { getAgentProfile } = await import("../registry/profiles.js");
      const { clearAgentProfileCache } = await import("../agent-registry.js");
      // `persistAgentProfile` was the seam's name for this.
      const { writeAgentProfile } = await import("../agent-registry.js");
      const existing = getAgentProfile(agentId);
      if (!existing) {
        return err("not_found", `no agent profile registered for '${agentId}'`);
      }

      const strengths = typeof params.strengths === "string" ? params.strengths.trim() : undefined;
      const description = typeof params.description === "string" ? params.description.trim() : undefined;
      const capabilities = toStringArray(params.capabilities);
      const antiPatterns = toStringArray(params.antiPatterns);
      let searchKeywords = toStringArray(params.searchKeywords);
      const fromTemplate =
        typeof params.searchKeywordsFromTemplate === "string" ? params.searchKeywordsFromTemplate.trim() : "";

      if (searchKeywords && fromTemplate) {
        return err("conflicting_params", "Pass searchKeywords OR searchKeywordsFromTemplate, not both.");
      }
      let sourceTemplateId: string | undefined;
      if (fromTemplate) {
        const { listTemplatesLite } = await import("../template-registry.js");
        const templates = await listTemplatesLite();
        const t = templates.find((x) => x.id === fromTemplate);
        if (!t) {
          return err("template_not_found", `no gallery pack with id '${fromTemplate}'`);
        }
        if (!t.searchKeywords || t.searchKeywords.length === 0) {
          return err("template_has_no_keywords", `pack '${fromTemplate}' carries no searchKeywords`);
        }
        searchKeywords = [...t.searchKeywords];
        sourceTemplateId = t.id;
      }

      if (strengths === undefined && description === undefined && !capabilities && !antiPatterns && !searchKeywords) {
        return err("nothing_to_update", "Pass at least one profile field to change.");
      }

      const previous: Record<string, unknown> = {};
      const merged: Record<string, unknown> = { ...existing };
      const setField = (key: string, value: unknown) => {
        previous[key] = (existing as any)[key];
        merged[key] = value;
      };
      if (strengths !== undefined) {
        setField("strengths", strengths);
      }
      if (description !== undefined) {
        setField("description", description);
      }
      if (capabilities) {
        setField("capabilities", capabilities);
      }
      if (antiPatterns) {
        setField("antiPatterns", antiPatterns);
      }
      if (searchKeywords) {
        setField("searchKeywords", searchKeywords);
      }

      // Persist WITHOUT `model`: boot applies the openclaw.json model.primary
      // override in-memory only ("runtime only, not persisted"); writing it
      // here would leave a stale pin in profile.json. Same rule as the
      // agent.profile.update RPC.
      const { model: _runtimeOnlyModel, ...persistable } = merged;
      try {
        await writeAgentProfile(persistable as any);
      } catch (e) {
        return jsonText({
          updated: false,
          error: "persist_failed",
          message: `Writing profile.json failed (${textFromUnknown(e)}), so nothing changed. Retry.`,
        });
      }
      // profile.json is the registry; drop the runtime's cached copy so the
      // next read reflects this without waiting on a stat tick.
      clearAgentProfileCache(agentId);

      try {
        emitAgentsUpdated({ action: "profile_update", agentId });
      } catch {
        /* UI nudge is non-fatal */
      }

      const changed = Object.keys(previous);
      return jsonText({
        updated: true,
        agentId,
        changed,
        previous,
        ...(sourceTemplateId ? { searchKeywordsCopiedFrom: sourceTemplateId } : {}),
        ...(searchKeywords ? { searchKeywords } : {}),
        message: `Updated ${changed.join(", ")} on '${agentId}'.${sourceTemplateId ? ` Search aliases copied verbatim from pack '${sourceTemplateId}' (${searchKeywords!.length} aliases).` : ""} Verify with a context_search agents probe if this was a routing change.`,
      });
    },
  };
}
