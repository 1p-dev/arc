/**
 * The words the Knowledge page uses for a project tree
 * (private-repo/1p/plans/projects/sections/07-project-parents.md, U2). The operator's ruling: parents
 * are tidiness, not confidentiality, so the copy never promises privacy or
 * separation; and "Inherited" already means Global, so a row from a project
 * above says "From <Project>" instead.
 *
 * Two halves: the text the new components carry in their source (string
 * literals and JSX text, comments and imports aside), and the sentences the
 * helpers build for every case.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ContextConnectionFromProject } from "@/gateway/contextConnectionsApi";
import { inheritedAccessOptions, knowledgeAccessLabel } from "@/pages/projects/knowledge/inherited-row-options";
import { passOnHelp } from "@/pages/projects/knowledge/pass-on";
import { searchModeNotice, searchModeOptions } from "@/pages/projects/knowledge/search-mode";

const KNOWLEDGE_DIR = path.resolve(__dirname, "../pages/projects/knowledge");

const FORBIDDEN = [/\binherited\b/i, /\bprivate\b/i, /\bprivacy\b/i, /\bblocked\b/i, /\bnot shared\b/i, /\bseparat/i];

/** What a reader can see in a source file: its string literals and JSX text. */
function visibleText(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
  const literals = [...code.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((match) => match[2]);
  const jsxText = [...code.matchAll(/>([^<>{}]+)</g)].map((match) => match[1].trim()).filter(Boolean);
  // A test id or a class token is not copy: one kebab-case word, no spaces.
  return [...literals, ...jsxText].filter((text) => !/^[a-z0-9]+(-[a-z0-9]+)+$/.test(text));
}

function offending(texts: readonly string[]): string[] {
  return texts.filter((text) => FORBIDDEN.some((pattern) => pattern.test(text)));
}

function fromProject(ceiling: "use" | "manage"): ContextConnectionFromProject {
  return {
    projectId: "g1",
    projectName: "Northwind Holding",
    depth: 2,
    access: ceiling,
    ceiling,
    ceilingProjectId: "europe",
    ceilingProjectName: "Europe",
    setting: null,
  };
}

describe("the Knowledge page's wording for a project tree", () => {
  it("the new wording never says Inherited, private, blocked, not shared or separate", () => {
    const files = readdirSync(KNOWLEDGE_DIR).filter((file) => /\.(ts|tsx)$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    const found = files.flatMap((file) =>
      offending(visibleText(readFileSync(path.join(KNOWLEDGE_DIR, file), "utf8"))).map((text) => `${file}: ${text}`),
    );
    expect(found).toEqual([]);

    const built = (["memory", "workspace", "source"] as const).flatMap((entityType) =>
      (["use", "manage"] as const).flatMap((ceiling) =>
        inheritedAccessOptions(entityType, fromProject(ceiling), "Acme Ltd").flatMap((option) => [
          option.label,
          option.reason ?? "",
        ]),
      ),
    );
    built.push(passOnHelp([]), passOnHelp(["Acme Ltd"]), passOnHelp(["Beta GmbH", "Europe", "Acme Ltd"]));
    built.push(
      ...[false, true].flatMap((hasSubProjects) =>
        searchModeOptions(hasSubProjects).flatMap((option) => [option.label, option.description]),
      ),
      ...(["auto", "named"] as const).flatMap((wanted) =>
        (["auto", "named", undefined] as const).map((shown) => searchModeNotice("Board minutes", wanted, shown).message),
      ),
    );
    expect(offending(built)).toEqual([]);
  });

  it("the scan reads string literals and JSX text but not comments", () => {
    const sample = [
      "// Inherited in a comment is fine",
      "/* so is private */",
      'const label = "Kept private";',
      "const node = <span>Inherited</span>;",
    ].join("\n");
    expect(offending(visibleText(sample))).toEqual(["Kept private", "Inherited"]);
  });

  it("the access words are today's words", () => {
    expect(knowledgeAccessLabel("use", "memory")).toBe("Use as knowledge");
    expect(knowledgeAccessLabel("manage", "memory")).toBe("Use and update");
    expect(knowledgeAccessLabel("use", "workspace")).toBe("Use files");
    expect(knowledgeAccessLabel("manage", "workspace")).toBe("Use and update files");
    expect(knowledgeAccessLabel("use", "source")).toBe("Use as knowledge");
  });
});
