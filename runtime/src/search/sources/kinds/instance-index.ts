/**
 * The instance's own full-text index: chats, jobs, tasks, workspace files,
 * agents and skills, by keyword, and chats by meaning when the operator has
 * switched that on. Its chat rows, by either, have already passed the
 * per-chat rule (`chat-hit-access.ts`) when they leave it.
 */

import { projectSkillScope, readScopeSearchableSkills } from "../../../agents/skills/project-skill-scope.js";
import { searchFts5 } from "../../context-search-providers.js";
import { DEFAULT_FTS5_TIMEOUT_MS } from "../../context-search-shared.js";
import type { SourceKind } from "../types.js";
import { THIS_INSTANCE } from "./catalogue-source.js";

export const instanceIndexKind: SourceKind = {
  id: "instance-index",
  async sources(caller) {
    const { agentId, workspaceDir, projectId, projectScope, profile } = caller;
    // Keyed on the chat's project alone, as this read always was: the skills
    // source and the loadability filter pass the agent too, so a passthrough
    // caller's project drops out of those and not out of this. Aligning them
    // changes what a passthrough caller sees; not done here.
    const skillScope = projectSkillScope({ projectId });
    const projectSkillNames =
      skillScope.layers.length > 0
        ? new Set((await readScopeSearchableSkills(skillScope)).map((skill) => skill.name))
        : undefined;
    const deadlineMs = profile.timeout ?? DEFAULT_FTS5_TIMEOUT_MS;
    return [
      {
        ref: "fts5",
        provider: THIS_INSTANCE,
        bucket: "full text",
        limitName: "fts5",
        needs: "keywords",
        dateFilter: true,
        own: false,
        billed: "automatic",
        deadlineMs,
        gated: true,
        search: (query, limit, report) =>
          searchFts5(
            query.keywords,
            profile.types,
            limit,
            query.after,
            query.before,
            { timeoutMs: deadlineMs, admitWithinMs: caller.admitWithinMs, acceptPartial: true },
            projectScope,
            projectSkillNames,
            // The context skills_load resolves in, so a skill row is one it loads.
            { agentId, workspaceDir, projectId, sessionKey: caller.sessionKey },
            // Whose chats it may read: public chats only fenced, and only on request.
            { requesterAgentId: agentId, publicChats: caller.publicChats },
            // The angle's question in words: with "Search chats by meaning" on, chats are found by meaning as well
            // (search/chat-meaning/). A keywords-only angle stays keyword-only.
            query.query,
            // Authorised workspaces when there is no project scope, so private workspaces stay private.
            caller.allowedWorkspaceIds,
            report?.markPartial,
          ),
      },
    ];
  },
};
