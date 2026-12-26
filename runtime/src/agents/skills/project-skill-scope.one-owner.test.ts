/**
 * ONE OWNER OF THE PROJECT SKILL SCOPE, enforced over the source text.
 *
 * `project-skill-scope.ts` decides which projects' skill libraries a context
 * reads and reads them. Until 2026-11-03 five consumers (the prompt build,
 * `skills_load`, `skills_search`, `context_search` and the search list) each
 * took the active project and read its skill list or visibility config
 * themselves, so a scope with a second layer (a project's ancestors) would have
 * had to be taught to every one of them. A behavioural test cannot see a sixth
 * consumer doing the same: it works, for one project.
 *
 * The check reads every production module under `src/` and `extensions/` and
 * fails on a call to a store reader of project skills outside the owner, the
 * store and the modules listed below. Each listed module works on one project it was handed
 * by name, never on the scope of an execution context, and the list says which
 * readers it may call. The remedy for a failure is to ask the owner.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ROOTS = ["src", "extensions"] as const;
const OWNER = "src/agents/skills/project-skill-scope.ts";
/** Defines the readers, and calls them for its own writes. */
const STORE = "src/projects/skills-store.ts";

/** The store's readers of a project's skill list, visibility config and bodies. */
const READERS = new Set(["readProjectSkillsConfig", "listProjectSkills", "resolveProjectSkill"]);

/** Modules that may call a reader, which readers, and why it is not the scope. */
const ALLOWED: Record<string, { readers: readonly string[]; why: string }> = {
  "src/agents/skills/resolution.ts": {
    readers: ["resolveProjectSkill"],
    why: "the precedence chain's project leg, called once per layer of the owner's scope",
  },
  "src/agents/skills/rpc.ts": {
    readers: ["listProjectSkills"],
    why: "the project.skills.* RPC handlers list and edit one named project",
  },
  "src/agents/tools/project-skills.ts": {
    readers: ["listProjectSkills", "resolveProjectSkill"],
    why: "project_skills lists or inspects one named project",
  },
  "src/agents/tools/project-skills-admin.ts": {
    readers: ["readProjectSkillsConfig"],
    why: "project_skills_admin edits one named project's visibility",
  },
  "src/backup/pack-skills.ts": {
    readers: ["listProjectSkills"],
    why: "backup packs each named project's bundles",
  },
  "src/context-connections/service.ts": {
    readers: ["listProjectSkills"],
    why: "Project Knowledge lists one named project's skills as its connections",
  },
  "src/context-connections/default-service.ts": {
    readers: ["listProjectSkills"],
    why: "the store binding behind the Project Knowledge listing",
  },
};

function isProductionSource(name: string): boolean {
  return /\.(?:ts|tsx|mts)$/.test(name) && !/\.(?:test|spec)\.|\.d\.ts$/.test(name);
}

function productionFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")
        ? []
        : productionFiles(full);
    }
    return isProductionSource(entry.name) ? [full] : [];
  });
}

/** The readers a module calls, bare or through a receiver (`deps.listProjectSkills(...)`). */
function readersCalled(file: string, text: string): Set<string> {
  const called = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name && READERS.has(name)) {
        called.add(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return called;
}

/** Every production module that calls a reader, with the readers it calls. */
function callers(): { scanned: number; calls: Map<string, Set<string>> } {
  const files = ROOTS.flatMap((root) => productionFiles(path.join(runtimeRoot, root)));
  const calls = new Map<string, Set<string>>();
  const mightCall = new RegExp(`\\b(?:${[...READERS].join("|")})\\b`);
  for (const full of files) {
    const text = fs.readFileSync(full, "utf8");
    if (!mightCall.test(text)) {
      continue;
    }
    const file = path.relative(runtimeRoot, full).split(path.sep).join("/");
    const called = readersCalled(file, text);
    if (called.size > 0) {
      calls.set(file, called);
    }
  }
  return { scanned: files.length, calls };
}

describe("the project skill scope has one owner", () => {
  const { scanned, calls } = callers();

  it("scans the runtime and finds the owner reading the list and the config", () => {
    expect(scanned).toBeGreaterThan(1000);
    expect([...(calls.get(OWNER) ?? [])].toSorted()).toEqual(["listProjectSkills", "readProjectSkillsConfig"]);
  });

  it("no other module reads a project's skills unless it works on one named project", () => {
    const offences = [...calls].flatMap(([file, called]) =>
      file === OWNER || file === STORE
        ? []
        : [...called]
            .filter((reader) => !ALLOWED[file]?.readers.includes(reader))
            .map((reader) => `${file} calls ${reader}: read the scope from ${OWNER}`),
    );
    expect(offences).toEqual([]);
  });

  it("lists no module that has stopped calling what it is allowed", () => {
    const stale = Object.entries(ALLOWED).flatMap(([file, { readers }]) =>
      readers.filter((reader) => !calls.get(file)?.has(reader)).map((reader) => `${file} no longer calls ${reader}`),
    );
    expect(stale).toEqual([]);
  });
});
