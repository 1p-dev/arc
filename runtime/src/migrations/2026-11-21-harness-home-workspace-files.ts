/**
 * Take Arc's workspace files out of the harness agents' homes, once: the
 * `BOOTSTRAP.md` and `SENTRY.md` that `ensureAgentWorkspace` wrote there.
 *
 * WHY. Every turn path asks `ensureAgentWorkspace` for the agent's workspace
 * with bootstrap files on, and a harness home holding only its `AGENTS.md`
 * looked fresh, so the first chat with `claude` or `codex` seeded main's
 * first-run onboarding playbook (BOOTSTRAP.md, "A new operator just arrived")
 * and a SENTRY.md into it (Frank, 21 Nov 2026). From this build `ensureAgentWorkspace` writes nothing
 * into a harness agent's home (`agents/workspace.ts`).
 *
 * WHAT IT DOES. In each harness agent's home (`agent_harness` rows), each of
 * the two files that still holds exactly what Arc seeds (the BOOTSTRAP.md
 * template, which an unfinished onboarding kept current, and the one-line
 * SENTRY.md stub) is removed. `prepare` reads the templates; `run` removes,
 * through the held home (`agent-harness/home.ts`): a link or a file another
 * name shares is never read, so nothing outside the home is decided on. One
 * line says what went (`evt=harness_home_workspace_files`).
 *
 * WHAT IT DOES NOT. Touch a file anybody changed, any other file in the home,
 * or an ordinary agent's workspace. Run again.
 */

import {
  readHarnessHomeFileSync,
  removeHarnessHomeFileIfUnchangedSync,
  visitHarnessHomesSync,
} from "../agents/agent-harness/home-files.js";
import { harnessAgentHome } from "../agents/agent-harness/start-target.js";
import { listAgentHarnesses } from "../agents/agent-harness/store.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_SENTRY_FILENAME,
  DEFAULT_SENTRY_TEMPLATE,
  loadTemplate,
} from "../agents/workspace.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const HARNESS_HOME_WORKSPACE_FILES_ID = "2026-11-21-harness-home-workspace-files";

/** The stable name of the line that says which files were removed. */
export const HARNESS_HOME_WORKSPACE_FILES_EVENT = "harness_home_workspace_files";

/** The files to look for, each with the content Arc seeds it with. */
type SeededFiles = { files: Array<{ name: string; content: string }> };

function readPrepared(context: PlayerOneMigrationContext): SeededFiles | undefined {
  const value = context.prepared as SeededFiles | undefined;
  return value && typeof value === "object" && Array.isArray(value.files) ? value : undefined;
}

/** Every harness home's file still as Arc seeded it, as `agent/file`, removed when `remove` is set; and the homes skipped. */
function seededCopies(prepared: SeededFiles, remove: boolean): { found: string[]; skipped: string[] } {
  const found: string[] = [];
  const homes = listAgentHarnesses().map((row) => ({ agentId: row.agentId, home: harnessAgentHome(row.agentId) }));
  const skipped = visitHarnessHomesSync(homes, (agentId, pinned) => {
    for (const file of prepared.files) {
      const seeded = remove
        ? removeHarnessHomeFileIfUnchangedSync(pinned, file.name, file.content)
        : Boolean(
            readHarnessHomeFileSync(pinned, file.name, Buffer.byteLength(file.content, "utf8"))?.equals(
              Buffer.from(file.content, "utf8"),
            ),
          );
      if (seeded) {
        found.push(`${agentId}/${file.name}`);
      }
    }
  });
  return { found, skipped };
}

export function createHarnessHomeWorkspaceFilesMigration(
  deps: { bootstrapTemplate?: () => Promise<string> } = {},
): PlayerOneMigration {
  return {
    id: HARNESS_HOME_WORKSPACE_FILES_ID,
    introducedIn: "4.0.38",
    kind: "boot-once",
    prepare: async (): Promise<SeededFiles> => {
      const files = [{ name: DEFAULT_SENTRY_FILENAME, content: DEFAULT_SENTRY_TEMPLATE }];
      try {
        const bootstrap = await (deps.bootstrapTemplate ?? (() => loadTemplate(DEFAULT_BOOTSTRAP_FILENAME)))();
        files.push({ name: DEFAULT_BOOTSTRAP_FILENAME, content: bootstrap });
      } catch {
        // A build without the template seeded no BOOTSTRAP.md either.
      }
      return { files };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("not prepared: the seeded templates were not read on this boot");
      }
      const { found: removed, skipped } = seededCopies(prepared, true);
      if (skipped.length > 0) {
        context.log.warn(
          `evt=${HARNESS_HOME_WORKSPACE_FILES_EVENT}_skipped homes=${skipped.join(",")}: a home that is a link or lies outside the workspaces folder was left alone`,
        );
      }
      context.log.info(
        `evt=${HARNESS_HOME_WORKSPACE_FILES_EVENT} removed=${removed.length}${removed.length ? ` (${removed.join(", ")})` : ""}: Arc's workspace files are out of the harness agents' homes`,
      );
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      return prepared !== undefined && seededCopies(prepared, false).found.length === 0;
    },
  };
}

export const migration: PlayerOneMigration = createHarnessHomeWorkspaceFilesMigration();
