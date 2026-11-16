/**
 * Plugin-migration chunk 22 series 3: the surface of the 18 tools before they
 * move, and `operator_notes`, `team_chat_display`, `agent_suggestions`,
 * `team_list` and `team_admin` since they shipped. A
 * tool's name, label, parameter
 * schema and description are its whole contract with the model -- the
 * description is prompt-visible byte for byte -- so each is pinned here
 * (descriptions by sha256: a verbatim move keeps the hash; any edit fails the
 * pin and is a deliberate, flagged change).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { createActiveRunsTool } from "../../runtime/src/agents/tools/active-runs.js";
import { createChatInfoTool } from "../../runtime/src/agents/tools/chat-info.js";
import { createEnvInfoTool } from "../../runtime/src/agents/tools/env-info.js";
import { createForgePackOpenTool } from "../../runtime/src/agents/tools/forge-pack-open.js";
import { createFlushModelCachesTool } from "../../runtime/src/agents/tools/model-cache-flush.js";
import { createOnboardingCompleteTool } from "../../runtime/src/agents/tools/onboarding-complete.js";
import { createOperatorNotesTool } from "../../runtime/src/agents/tools/operator-notes.js";
import { createProjectAdminTool } from "../../runtime/src/agents/tools/project-admin.js";
import { createProjectCurrentTool } from "../../runtime/src/agents/tools/project-current.js";
import { createProjectGetTool } from "../../runtime/src/agents/tools/project-get.js";
import { createProjectListTool } from "../../runtime/src/agents/tools/project-list.js";
import { createProjectMembershipTool } from "../../runtime/src/agents/tools/project-membership.js";
import { createProjectSessionsTool } from "../../runtime/src/agents/tools/project-sessions.js";
import { createProjectSkillsAdminTool } from "../../runtime/src/agents/tools/project-skills-admin.js";
import { createProjectSkillsTool } from "../../runtime/src/agents/tools/project-skills.js";
import { createSubagentRunsTool } from "../../runtime/src/agents/tools/subagent-runs.js";
import { createSuggestionRecordTool } from "../../runtime/src/agents/tools/suggestion-record.js";
import { createAgentSuggestionsTool } from "../../runtime/src/agents/sandbox/tools/agent-suggestions.js";
import { createTeamChatDisplayTool } from "../../runtime/src/agents/tools/team-chat-display.js";
import { createTeamAdminTool } from "../../runtime/src/agents/tools/teams/team-admin.js";
import { createTeamListTool } from "../../runtime/src/agents/tools/teams/team-list.js";
import { createTodoTool } from "../../runtime/src/agents/tools/todo.js";

const KEY = "agent:main:aa:k";

/** Every factory, constructed the way its registration site constructs it. */
const FACTORIES: Record<string, () => any> = {
  active_runs: () => createActiveRunsTool(),
  chat_info: () => createChatInfoTool({ sessionKey: KEY }),
  env_info: () => createEnvInfoTool(),
  forge_pack_open: () => createForgePackOpenTool(),
  model_cache_flush: () => createFlushModelCachesTool(),
  onboarding_complete: () => createOnboardingCompleteTool("main", KEY),
  operator_notes: () => createOperatorNotesTool({ agentId: "main", sessionKey: KEY }),
  project_admin: () => createProjectAdminTool({ repairRequiredAgentResources: async () => ({ ok: true }) } as any),
  project_current: () => createProjectCurrentTool(KEY),
  project_get: () => createProjectGetTool(KEY),
  project_list: () => createProjectListTool(),
  project_membership: () => createProjectMembershipTool(KEY),
  project_sessions: () => createProjectSessionsTool(),
  project_skills_admin: () => createProjectSkillsAdminTool(KEY),
  project_skills: () => createProjectSkillsTool(KEY),
  subagent_runs: () => createSubagentRunsTool(),
  suggestion_record: () => createSuggestionRecordTool("main", KEY),
  agent_suggestions: () => createAgentSuggestionsTool("main"),
  team_chat_display: () => createTeamChatDisplayTool(),
  team_admin: () => createTeamAdminTool({ agentId: "main", sessionKey: KEY }),
  team_list: () => createTeamListTool({ agentId: "main", sessionKey: KEY }),
  todo: () => createTodoTool({ sessionKey: KEY, agentId: "main" }),
};

function sha(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex").slice(0, 16);
}

// The pin lives beside this file; UPDATE_TOOL_SURFACE=1 rewrites it after a
// deliberate surface change (the register-order.json mechanism). A move must
// keep every byte, so the pin holds across it untouched.
const PIN_FILE = resolve(import.meta.dirname, "agent-tools-surface.json");

describe("the pinned tools' surface", () => {
  const tools = Object.entries(FACTORIES).map(([key, make]) => {
    const t = make();
    return { key, t };
  });

  it("constructs each factory the way its registration site does", () => {
    for (const { key, t } of tools) {
      expect(typeof t.name, key).toBe("string");
      expect(typeof t.description, key).toBe("string");
      expect(typeof t.execute, key).toBe("function");
    }
  });

  it("the tool-name set is exactly the pinned set", () => {
    expect(tools.map(({ t }) => t.name).toSorted()).toEqual([
      "agent_suggestions",
      "chat_info",
      "env_info",
      "forge_pack_open",
      "oc_active_runs",
      "oc_flush_model_caches",
      "oc_subagent_runs",
      "onboarding_complete",
      "operator_notes",
      "project_admin",
      "project_current",
      "project_get",
      "project_list",
      "project_membership",
      "project_sessions",
      "project_skills",
      "project_skills_admin",
      "suggestion_record",
      "team_admin",
      "team_chat_display",
      "team_list",
      "todo",
    ]);
  });

  it("labels, description bytes (by hash) and parameter keys hold per tool (UPDATE_TOOL_SURFACE=1 rewrites)", () => {
    const actual = Object.fromEntries(
      tools
        .map(({ t }) => [
          t.name,
          [t.label ?? "", sha(t.description), Object.keys(t.parameters?.properties ?? {}).toSorted()],
        ])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
    if (process.env.UPDATE_TOOL_SURFACE === "1" || !existsSync(PIN_FILE)) {
      writeFileSync(PIN_FILE, `${JSON.stringify(actual, null, 2)}\n`, "utf-8");
    }
    expect(actual).toEqual(JSON.parse(readFileSync(PIN_FILE, "utf-8")));
  });
});
