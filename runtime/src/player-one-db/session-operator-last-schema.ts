import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";

/**
 * Per-operator last-written timestamp per chat, driving the sidebar's
 * "My chats" mode (T-1212 / D-1212).
 *
 * Each person's sidebar sorts by when THEY last wrote in each chat, across all
 * projects and agents or narrowed to one project and/or one agent, without
 * scanning `session_index` or sorting in a temp b-tree. `project_id` and
 * `agent_id` are mirrored here from `session_index` (and kept in step by
 * triggers on `session_index`) so every scope walks one covering prefix of a
 * recency index and joins `session_index` by primary key.
 */
export function ensureSessionOperatorLastSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_operator_last (
      operator_id TEXT NOT NULL CHECK (length(trim(operator_id)) > 0),
      session_key TEXT NOT NULL CHECK (length(trim(session_key)) > 0),
      last_at     TEXT NOT NULL CHECK (length(trim(last_at)) > 0),
      project_id  TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}' CHECK (length(trim(project_id)) > 0),
      agent_id    TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
      PRIMARY KEY (operator_id, session_key)
    );

    -- One recency index per sidebar scope so listSidebarChats walks rows in
    -- order and stops at LIMIT + 1 without a temp b-tree.
    CREATE INDEX IF NOT EXISTS idx_session_operator_last_recency
      ON session_operator_last(operator_id, last_at DESC, session_key);
    CREATE INDEX IF NOT EXISTS idx_session_operator_last_project_recency
      ON session_operator_last(operator_id, project_id, last_at DESC, session_key);
    CREATE INDEX IF NOT EXISTS idx_session_operator_last_agent_recency
      ON session_operator_last(operator_id, agent_id, last_at DESC, session_key);
    CREATE INDEX IF NOT EXISTS idx_session_operator_last_project_agent_recency
      ON session_operator_last(operator_id, project_id, agent_id, last_at DESC, session_key);

    -- Keeps project-move and delete triggers O(1) per chat instead of scanning
    -- the whole participation table.
    CREATE INDEX IF NOT EXISTS idx_session_operator_last_session_key
      ON session_operator_last(session_key);

    CREATE TRIGGER IF NOT EXISTS trg_session_index_operator_last_insert
    AFTER INSERT ON session_index
    BEGIN
      UPDATE session_operator_last
         SET project_id = NEW.projectId,
             agent_id = CASE
               WHEN length(trim(COALESCE(NEW.agentId, ''))) > 0 THEN NEW.agentId
               ELSE agent_id
             END
       WHERE session_key = NEW.sessionKey
         AND (project_id <> NEW.projectId OR (length(trim(COALESCE(NEW.agentId, ''))) > 0 AND agent_id <> NEW.agentId));
    END;

    CREATE TRIGGER IF NOT EXISTS trg_session_index_operator_last_project_update
    AFTER UPDATE OF projectId, agentId ON session_index
    WHEN NEW.projectId IS NOT OLD.projectId OR NEW.agentId IS NOT OLD.agentId
    BEGIN
      UPDATE session_operator_last
         SET project_id = NEW.projectId,
             agent_id = CASE
               WHEN length(trim(COALESCE(NEW.agentId, ''))) > 0 THEN NEW.agentId
               ELSE agent_id
             END
       WHERE session_key = NEW.sessionKey;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_session_index_operator_last_delete
    AFTER DELETE ON session_index
    BEGIN
      DELETE FROM session_operator_last WHERE session_key = OLD.sessionKey;
    END;
  `);
}
