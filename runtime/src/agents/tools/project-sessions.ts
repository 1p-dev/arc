import { sessionIndexGet, sessionIndexTeamKeys } from "../../chat-catalog/session-index.js";
import { getProject, getSessionProjectId, resolveProjectIdByIdOrName } from "../../projects/store.js";
import { chatRowSpeaker } from "../../sessions/chat-row-speaker.js";
import { chatFenceSender, fenceChatText, isPublicChat } from "../../sessions/public-chat.js";
import { changeSessionProjects } from "../../sessions/session-project-change.js";

/**
 * A chat's title as this tool shows it: the model writes it from the chat's
 * first message, so a public sandboxed agent's or a stranger's chat has it
 * fenced as untrusted (review of audit item A3, note N2).
 */
function shownTitle(sessionKey: string, title: string | null): string | null {
  if (!title) {
    return title;
  }
  const speaker = chatRowSpeaker({ sessionKey, docType: "session", publicChat: isPublicChat(sessionKey) });
  return speaker.untrusted ? fenceChatText(title, chatFenceSender(speaker)) : title;
}

function sessionKeys(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("session_keys_required");
  }
  const keys = [
    ...new Set(
      value.map((item) => {
        if (typeof item !== "string" || !item.trim()) {
          throw new Error("session_key_required");
        }
        return item.trim();
      }),
    ),
  ];
  if (keys.length === 0) {
    throw new Error("session_keys_required");
  }
  if (keys.length > 500) {
    throw new Error("session_batch_too_large");
  }
  return keys;
}

export function createProjectSessionsTool() {
  return {
    name: "project_sessions",
    label: "Project Chats",
    description:
      "Inspect or assign up to 500 existing chats to one project by exact session key. A chat moves with its team: its lead and every helper chat under the same root move too, and are listed with `withTeam: true`. Assignments update the authoritative project store and session index, clear each moved chat's session-loaded skills and skill snapshot, and append a model-visible system notice without starting a turn. Use dry_run to preview a batch; results include each chat's previous project so a move can be reversed. Operator-only.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["inspect", "set"],
          description: "Inspect current assignments, or assign every supplied chat to one project.",
        },
        session_keys: {
          type: "array",
          minItems: 1,
          maxItems: 500,
          items: { type: "string" },
          description: "Exact session keys. Resolve and review them before changing assignments.",
        },
        project: {
          type: "string",
          description: "Target project id or exact name. Required for set.",
        },
        dry_run: {
          type: "boolean",
          description: "Preview a set operation without writing anything.",
        },
      },
      required: ["action", "session_keys"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const action = raw.action;
        if (action !== "inspect" && action !== "set") {
          throw new Error("invalid_project_sessions_action");
        }
        const keys = sessionKeys(raw.session_keys);
        const rows = keys.map((sessionKey) => ({ sessionKey, row: sessionIndexGet(sessionKey) }));
        const missing = rows.filter(({ row }) => row === null).map(({ sessionKey }) => sessionKey);
        if (missing.length > 0) {
          throw new Error(`sessions_not_found:${missing.join(",")}`);
        }

        const before = rows.map(({ sessionKey, row }) => {
          const previousProjectId = getSessionProjectId(sessionKey);
          return {
            sessionKey,
            title: shownTitle(sessionKey, row!.title),
            previousProjectId,
            previousProjectName: getProject(previousProjectId)?.name ?? null,
          };
        });

        if (action === "inspect") {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ ok: true, action, sessions: before }, null, 2),
              },
            ],
          };
        }

        const projectValue = typeof raw.project === "string" ? raw.project.trim() : "";
        if (!projectValue) {
          throw new Error("project_id_required");
        }
        const projectId = resolveProjectIdByIdOrName(projectValue);
        const project = getProject(projectId)!;
        const dryRun = raw.dry_run === true;
        // The team members the move carries along, so a dry run previews them
        // and a real move reports them. The write recomputes the team itself.
        const requested = new Set(keys);
        const teamOnly = sessionIndexTeamKeys(keys)
          .filter((sessionKey) => !requested.has(sessionKey))
          .map((sessionKey) => {
            const previousProjectId = getSessionProjectId(sessionKey);
            return {
              sessionKey,
              title: shownTitle(sessionKey, sessionIndexGet(sessionKey)?.title ?? null),
              previousProjectId,
              previousProjectName: getProject(previousProjectId)?.name ?? null,
              withTeam: true,
            };
          });
        const changedCount = [...before, ...teamOnly].filter((item) => item.previousProjectId !== projectId).length;
        let changes: Awaited<ReturnType<typeof changeSessionProjects>> = [];
        if (!dryRun) {
          changes = await changeSessionProjects(keys, projectId);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ok: true,
                  action,
                  dryRun,
                  project,
                  changedCount,
                  ...(dryRun
                    ? {}
                    : {
                        resetCount: changes.filter((item) => item.clearedSkillState.changed).length,
                        noticeFailures: changes
                          .filter((item) => item.notice?.ok === false)
                          .map((item) => ({ sessionKey: item.sessionKey, error: item.notice.error })),
                      }),
                  sessions: [...before, ...teamOnly].map((item) => ({ ...item, projectId })),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            },
          ],
          isError: true,
        };
      }
    },
  };
}
