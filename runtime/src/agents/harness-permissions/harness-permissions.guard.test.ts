import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Who may start, message, drive, make or change a harness agent, and give it
 * keys and MCP servers, is decided in one folder, `agents/harness-permissions/`,
 * and read from one file, its `index.ts` (Frank, 21 Nov 2026: "make sure all
 * that permissions code is properly centralized btw, so we dont have bits and
 * pieces of it everywhere"). Modelled on `apps/permissions/permissions.guard.test.ts`.
 *
 * This reads the runtime's source and fails on three kinds of scatter, naming the file:
 *
 * - an import of one of the folder's parts from outside it: everything outside imports `index.js`;
 * - a file outside that asks the rules (imports `index.js`) and that `index.ts`'s header does not name as a door;
 * - a rule read by hand outside the folder: the operator's list of allowed harnesses (`acp.allowedAgents`, by a
 *   path or destructured) outside the config's own schema and types, or the coding-harness mark (`TOOLS_ACP_HARNESS`,
 *   or `oc_sessions_spawn` looked up in an allowlist by hand) outside the tool groups that define it;
 * - a rule the folder owns defined outside it (the scheduled job's maker, what an edit does to its stamp and which
 *   chats a job may be bound to, which settings change ends a session, Arc's MCP reach and loopback check, the
 *   folder-reach settings), a retired name of one, or the folder-reach settings' own literals written outside it.
 *   Comments are left out, so a comment may still say why.
 *
 * - a message stamped with the origin alone: `originStamp(` is called only in `sessions/message-origin.ts`, so every
 *   hop stamps through `turnProvenanceStamp` or a paired reader and carries the scheduled jobs a harness's door judges
 *   with the origin (the review of lane G, eddd3a0a5b, G1 to G3).
 *
 * Every path the header names must exist, so the list cannot go stale.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RULES = path.join(SRC, "agents", "harness-permissions");
const INDEX = path.join(RULES, "index.ts");

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        files.push(...sourceFiles(full));
      }
    } else if (/\.(ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join("/");
const outside = sourceFiles(SRC).filter((file) => !file.startsWith(RULES + path.sep));
const isTest = (file: string) => /\.test\.|test-helpers|test-support|test-fixtures|\/test\//.test(rel(file));

/** Module specifiers in static and dynamic imports, re-exports, and vitest's mocks. */
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|importActual)(?:<[^>]*>)?\(\s*)["']([^"']+)["']/g;

/** Comments out, so only code is read. A `//` inside a string (a URL) follows a non-space and is kept. */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

/** Where each relative specifier of a file points, without its extension. */
function targetsOf(file: string): string[] {
  const targets: string[] = [];
  for (const match of fs.readFileSync(file, "utf8").matchAll(SPECIFIER)) {
    const specifier = match[1];
    if (specifier.startsWith(".")) {
      targets.push(path.resolve(path.dirname(file), specifier).replace(/\.(js|ts)$/, ""));
    }
  }
  return targets;
}

/** The `runtime/src`-relative paths `index.ts`'s header names. */
function listedDoors(): Set<string> {
  const header = fs.readFileSync(INDEX, "utf8").split("*/")[0] ?? "";
  return new Set([...header.matchAll(/`([a-z0-9-]+(?:\/[a-z0-9.-]+)+\.ts)`/g)].map((match) => match[1]));
}

/** The config's own schema, types and help, which name the field; everything else asks the rules. */
const CONFIG_SCHEMA = /^config\/(zod-schema|schema\.|types\.)/;
/** `acp.allowedAgents` read by a property path. */
const ACP_ALLOWED_BY_PATH = /\bacp\??\.allowedAgents\b/;
/** `const { allowedAgents } = cfg.acp ...`: destructured from the acp block (hooks.allowedAgents is another field). */
const ACP_ALLOWED_DESTRUCTURED = /\{[^}]*\ballowedAgents\b[^}]*\}\s*=\s*[^;\n]*\bacp\b/;
/** The mark read by hand from an allowlist (`.has("oc_sessions_spawn")`), not through `sessionMayStartHarness`. */
const MARK_LITERAL_READ = /\.(has|includes)\(\s*["']oc_sessions_spawn["']\s*\)/;
/**
 * Rules whose one definition is in the folder (the maker and what keeps its stamp honest, a job's lineage on an edit,
 * where a job may be bound and where a main job runs, tightening, Arc's MCP reach, folder-reach settings).
 */
const RULES_DEFINED_HERE = [
  "scheduledJobMaker",
  "jobTargetRefusal",
  "makerStampAfterEdit",
  "parentJobsAfterEdit",
  "mainJobRunsIsolated",
  "patchReshapesJob",
  "harnessChangeTightens",
  "harnessSessionHasArcMcp",
  "harnessFolderReachSettings",
  "harnessScopeVerdict",
  "harnessAgentUseRefusal",
  "isPersonsOwnChatTurn",
];
/** Names a rule had before it moved into the folder; they must not come back. */
const RETIRED_NAMES = [
  "cronJobCreatingSession",
  "sessionInputTargetRefusal",
  // Arc's MCP reaches every harness everywhere since lane L; there is no route to check and no loopback address.
  "harnessArcMcpReaches",
  "isLoopbackMcpUrl",
];
/** The folder-reach hardening's own settings, written only by `computer.ts`'s `harnessFolderReachSettings`. */
const SETTING_LITERALS = ["allowUnsandboxedCommands", "disableAllHooks"];
/** The one module that may build an origin-only stamp; every hop uses the paired `turnProvenanceStamp`. */
const ORIGIN_MODULE = "sessions/message-origin.ts";
/** The tool groups that define the coding-harness mark and spread it into the role groups. */
const TOOL_GROUPS = new Set(["agents/tools/policy/agent-tool-groups.ts", "agents/tools/policy/agent-groups-access.ts"]);

describe("agents/harness-permissions is one entry with private parts", () => {
  it("is imported from outside only through its index", () => {
    const offenders: string[] = [];
    for (const file of outside) {
      for (const target of targetsOf(file)) {
        if (target.startsWith(RULES + path.sep) && target !== path.join(RULES, "index")) {
          offenders.push(`${rel(file)} imports ${path.relative(SRC, target)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("names doors that exist", () => {
    const doors = listedDoors();
    expect(doors.size).toBeGreaterThan(0);
    expect([...doors].filter((door) => !fs.existsSync(path.join(SRC, door)))).toEqual([]);
  });

  it("is asked only by the doors its header names", () => {
    const doors = listedDoors();
    const unlisted = outside
      .filter((file) => !isTest(file) && !doors.has(rel(file)))
      .filter((file) => targetsOf(file).includes(path.join(RULES, "index")))
      .map(rel);
    expect(unlisted).toEqual([]);
  });

  it("is the only place the allowed harnesses and the coding-harness mark are read", () => {
    const byHand = outside
      .filter((file) => !isTest(file))
      .filter((file) => {
        const code = codeOf(fs.readFileSync(file, "utf8"));
        // `acp.allowedAgents` however it is read: by a property path, or destructured from the acp block.
        const allowed =
          (ACP_ALLOWED_BY_PATH.test(code) || ACP_ALLOWED_DESTRUCTURED.test(code)) && !CONFIG_SCHEMA.test(rel(file));
        const mark =
          (/\bTOOLS_ACP_HARNESS\b/.test(code) || MARK_LITERAL_READ.test(code)) && !TOOL_GROUPS.has(rel(file));
        return allowed || mark;
      })
      .map(rel);
    expect(byHand).toEqual([]);
  });

  // The security review of lane G (b0319c5f87, L6): rules that lived outside the folder, where the guard could not
  // see them. Each is defined only here now; outside it is reached through the index, by name.
  it("is the only place its rules are defined, and no retired one comes back", () => {
    const definedOutside = outside
      .filter((file) => !isTest(file))
      .flatMap((file) => {
        const code = codeOf(fs.readFileSync(file, "utf8"));
        return [
          ...RULES_DEFINED_HERE.filter((name) =>
            new RegExp(`\\b(function|const|let|class)\\s+${name}\\b`).test(code),
          ).map((name) => `${rel(file)} defines ${name}`),
          ...RETIRED_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(code)).map(
            (name) => `${rel(file)} names retired ${name}`,
          ),
          ...SETTING_LITERALS.filter((literal) => code.includes(literal)).map(
            (literal) => `${rel(file)} writes ${literal}`,
          ),
        ];
      });
    expect(definedOutside).toEqual([]);
  });

  // The review of lane G (eddd3a0a5b), G1 to G3: every hop that dropped a turn's scheduled jobs copied its origin
  // alone. The origin and the jobs travel as one stamp, and only the origin's own module builds an origin-only one.
  it("stamps no message with its origin alone outside the origin's own module", () => {
    const originOnly = sourceFiles(SRC)
      .filter((file) => !isTest(file) && rel(file) !== ORIGIN_MODULE)
      .filter((file) => /\boriginStamp\s*\(/.test(codeOf(fs.readFileSync(file, "utf8"))))
      .map(rel);
    expect(originOnly).toEqual([]);
  });
});
