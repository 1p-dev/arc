import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { BACKUP_STATUS_TOOL_NAME, restoreImportLink } from "./status-tool.js";

/**
 * The agents' backup skills against the contracts' closed code lists.
 *
 * Every blocker, refusal, checklist kind and state the Backups page and the
 * `backup_status` tool can report is a union in `full-contracts.ts`. An agent
 * reads those codes and has to turn each into plain words and a fix, which it
 * can only do from the skills. So each code must appear, in backticks, in the
 * skill that owns its area: a code added to a union without guidance fails
 * here, rather than reaching an operator as an unexplained word.
 *
 * The unions are read from the source with the TypeScript parser, following a
 * member that names another type into the file it is imported from, so the
 * test needs no list of codes of its own.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS = path.join(here, "full-contracts.ts");
const ASSETS = path.resolve(here, "../../assets");

const SKILL_FILES = {
  "backup-router": "skills/backup-router/SKILL.md",
  "backup-move": "skill-data/backup-move/SKILL.md",
  "backup-restore": "skill-data/backup-restore/SKILL.md",
  "ui-backups": "skill-data/ui-backups/SKILL.md",
} as const;
type SkillName = keyof typeof SKILL_FILES;

/** Which skill words which union. */
const COVERAGE: ReadonlyArray<{ type: string; skill: SkillName }> = [
  { type: "PreviewBlockerCode", skill: "backup-restore" },
  { type: "FinishChecklistKind", skill: "backup-restore" },
  { type: "ImportStatusV7", skill: "backup-restore" },
  { type: "ImportPhase", skill: "backup-restore" },
  { type: "StoppedRestoreLeft", skill: "backup-restore" },
  { type: "MoveRefusal", skill: "backup-move" },
  { type: "MoveCodeError", skill: "backup-move" },
  { type: "MoveSourceState", skill: "backup-move" },
  { type: "MovePartState", skill: "backup-move" },
  { type: "PullState", skill: "backup-move" },
  { type: "ExportStatus", skill: "ui-backups" },
  { type: "ExportPhase", skill: "ui-backups" },
  { type: "PreparedPartState", skill: "ui-backups" },
  { type: "ReauthRefusalCode", skill: "backup-router" },
  { type: "PassphraseRefusalCode", skill: "ui-backups" },
  { type: "UnlockRefusalCode", skill: "backup-restore" },
  { type: "RestoreAccessStoreKind", skill: "backup-restore" },
  { type: "PreviewItemProblemCode", skill: "backup-restore" },
  { type: "FreshCheckStore", skill: "backup-restore" },
];

/** Where a backup's start refuses (`backup.export.start`, and `backup.move.issue`, which prepares one). */
const FULL_BACKUP = path.join(here, "full-backup.ts");

/** The bound a backup's entries meet, as `manifest.ts` declares it. */
const MANIFEST = path.join(here, "manifest.ts");

/** The move's pull, whose confirmation step (`backup.pull.confirm`) refuses with the blockers its preflight finds. */
const PULL_TARGET = path.join(here, "move", "target.ts");

/** The UI's Backups routes, which the skills name for the operator. */
const UI_SECTIONS = path.resolve(here, "../../../ui/src/pages/backups/sections.ts");

function readSkill(name: SkillName): string {
  return readFileSync(path.join(ASSETS, SKILL_FILES[name]), "utf8");
}

function frontmatter(text: string): Record<string, string> {
  const block = /^---\n([\s\S]*?)\n---/.exec(text.replace(/\r\n/g, "\n"))?.[1] ?? "";
  const fields: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const match = /^([a-z-]+):\s*(.*)$/i.exec(line);
    if (match) {
      fields[match[1]] = match[2].replace(/^"|"$/g, "");
    }
  }
  return fields;
}

const parsed = new Map<string, ts.SourceFile>();
function sourceFile(file: string): ts.SourceFile {
  let source = parsed.get(file);
  if (!source) {
    source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    parsed.set(file, source);
  }
  return source;
}

/** The module a type name is imported from in `file`, and its name there. */
function importedFrom(file: string, name: string): { file: string; name: string } | null {
  for (const statement of sourceFile(file).statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) {
      continue;
    }
    for (const element of bindings.elements) {
      if (element.name.text === name) {
        const target = path.resolve(path.dirname(file), statement.moduleSpecifier.text).replace(/\.js$/, ".ts");
        return { file: target, name: (element.propertyName ?? element.name).text };
      }
    }
  }
  return null;
}

/** Every string literal a type alias's union can take, following named members to their declarations. */
function unionMembers(file: string, typeName: string): string[] {
  const alias = sourceFile(file).statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === typeName,
  );
  if (!alias) {
    const imported = importedFrom(file, typeName);
    if (!imported) {
      throw new Error(`${typeName} is neither declared in nor imported by ${path.basename(file)}`);
    }
    return unionMembers(imported.file, imported.name);
  }
  const members: string[] = [];
  const visit = (node: ts.TypeNode): void => {
    if (ts.isUnionTypeNode(node)) {
      node.types.forEach(visit);
    } else if (ts.isParenthesizedTypeNode(node)) {
      visit(node.type);
    } else if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      members.push(node.literal.text);
    } else if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && !node.typeArguments) {
      members.push(...unionMembers(file, node.typeName.text));
    } else {
      throw new Error(`${typeName} has a member this test cannot read: ${node.getText()}`);
    }
  };
  visit(alias.type);
  return members;
}

/** The blocker codes the pull's `preflight` can raise, read from its source. */
function pullConfirmBlockers(): string[] {
  const codes = new Set<string>();
  const visit = (node: ts.Node, inPreflight: boolean): void => {
    const inside = inPreflight || (ts.isMethodDeclaration(node) && node.name.getText() === "preflight");
    if (
      inside &&
      ts.isPropertyAssignment(node) &&
      node.name.getText() === "code" &&
      ts.isStringLiteral(node.initializer)
    ) {
      codes.add(node.initializer.text);
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(sourceFile(PULL_TARGET), false);
  return [...codes];
}

/** Every route under the Backups page the UI serves, from its own route table. */
function uiBackupsRoutes(): Set<string> {
  const text = readFileSync(UI_SECTIONS, "utf8");
  const base = /BACKUPS_BASE_PATH = "([^"]+)"/.exec(text)?.[1];
  const chosen = /CHOSEN_ITEMS_SEGMENT = "([^"]+)"/.exec(text)?.[1];
  const block = /BACKUPS_SECTIONS: readonly BackupsSection\[\] = \[([\s\S]*?)\]/.exec(text)?.[1] ?? "";
  const tabs = /BACKUPS_TABS: readonly BackupsTab\[\] = \[([\s\S]*?)\]/.exec(text)?.[1] ?? "";
  const slugs = Object.fromEntries(
    [...(/BACKUPS_ROUTE_SLUGS[^{]*\{([\s\S]*?)\}/.exec(text)?.[1] ?? "").matchAll(/(\w+): "([^"]+)"/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  if (!base || !chosen || !block || !tabs) {
    throw new Error("the UI's Backups route table has changed shape; update this reader");
  }
  // Backup is the bare path; every other tab and section is a slug under it.
  const places = [...tabs.matchAll(/"(\w+)"/g), ...block.matchAll(/"(\w+)"/g)]
    .map((m) => m[1])
    .filter((place) => place !== "backup")
    .map((place) => slugs[place] ?? place);
  return new Set([base, `${base}/restore/${chosen}`, ...places.map((slug) => `${base}/${slug}`)]);
}

describe("the backup skills word every code the contracts can report", () => {
  for (const { type, skill } of COVERAGE) {
    it(`${skill} explains every ${type}`, () => {
      const members = unionMembers(CONTRACTS, type);
      expect(members.length, type).toBeGreaterThan(1);
      const text = readSkill(skill);
      const missing = members.filter((member) => !text.includes(`\`${member}\``));
      expect(missing, `${type} members with no guidance in ${skill}`).toEqual([]);
    });
  }

  it("explains every check that holds a pull before anything moves", () => {
    const codes = pullConfirmBlockers();
    expect(codes).toEqual(expect.arrayContaining(["too_new", "wont_fit", "not_fresh", "passphrase_required"]));
    const text = readSkill("backup-move");
    expect(codes.filter((code) => !text.includes(`\`${code}\``))).toEqual([]);
  });

  it("explains every code a backup's start refuses with, and the entry bound as it is", () => {
    const codes = unionMembers(FULL_BACKUP, "BackupStartRefusalCode");
    expect(codes).toEqual(expect.arrayContaining(["invalid_scope", "wont_fit", "too_many_files"]));
    const text = readSkill("ui-backups");
    expect(codes.filter((code) => !text.includes(`\`${code}\``))).toEqual([]);
    const bound = /export const MAX_ARCHIVE_ENTRIES = ([\d_]+);/.exec(readFileSync(MANIFEST, "utf8"))?.[1];
    expect(bound, "MAX_ARCHIVE_ENTRIES in manifest.ts").toBeDefined();
    const words = new Intl.NumberFormat("en-GB").format(Number(bound?.replaceAll("_", "")));
    expect(text).toContain(`more than ${words} files`);
    expect(readSkill("backup-move")).toContain(`more than ${words} files`);
  });

  it("reads a union through an import, so a type widened elsewhere is still covered", () => {
    // ImportStatusV7 = ImportStatus (registry.ts) | two members of its own.
    expect(unionMembers(CONTRACTS, "ImportStatusV7")).toEqual(
      expect.arrayContaining(["uploading", "needs_attention", "previewing", "awaiting_restart"]),
    );
  });
});

describe("the backup skill family", () => {
  it("has one searchable router and hidden children behind it", () => {
    const router = frontmatter(readSkill("backup-router"));
    expect(router.name).toBe("backup-router");
    expect(router.tier).toBe("deferred");
    expect(router.parent).toBeUndefined();
    for (const child of ["backup-move", "backup-restore"] as const) {
      const fields = frontmatter(readSkill(child));
      expect(fields.name, child).toBe(child);
      expect(fields.parent, child).toBe("backup-router");
    }
    expect(frontmatter(readSkill("ui-backups")).parent).toBe("ui-admin");
  });

  it("routes to every child and names the read-only tool", () => {
    const router = readSkill("backup-router");
    for (const name of ["backup-move", "backup-restore", "ui-backups"]) {
      expect(router, name).toContain(`\`${name}\``);
    }
    expect(router).toContain(`\`${BACKUP_STATUS_TOOL_NAME}\` tool`);
    expect(readSkill("ui-backups")).toContain("`backup-router` skill");
  });

  it("keeps the router a map", () => {
    expect(readSkill("backup-router").split("\n").length).toBeLessThan(80);
  });

  it("says plainly which steps stay with the operator", () => {
    const allowed = /## What you may do\n([\s\S]*?)\n## /.exec(readSkill("backup-router"))?.[1] ?? "";
    for (const step of ["Starting a backup", "move code", "passphrase", "a full restore", "**Go live**"]) {
      expect(allowed, step).toContain(step);
    }
    expect(allowed).toContain("the operator's own");
    // The one step an agent takes itself, and where it is told how.
    expect(allowed).toContain("`import-export` toolset");
  });

  it("gives the same import link the tool gives", () => {
    expect(restoreImportLink("abc123")).toBe("/admin/backups/restore?import=abc123");
    for (const skill of ["backup-restore", "ui-backups"] as const) {
      expect(readSkill(skill), skill).toContain("/admin/backups/restore");
    }
    expect(readSkill("backup-restore")).toContain("`/admin/backups/restore?import=<id>`");
  });

  it("names only routes the Backups page serves", () => {
    const served = uiBackupsRoutes();
    const files = [
      ...Object.values(SKILL_FILES),
      "skills/admin-ui-pages/SKILL.md",
      "skills/web-ui-pages/SKILL.md",
      "skill-data/ui-admin/SKILL.md",
      "skill-data/player-one-ui/SKILL.md",
      "skills/ui-assistant-sitemap/SKILL.md",
    ];
    for (const file of files) {
      const text = readFileSync(path.join(ASSETS, file), "utf8");
      for (const [, route] of text.matchAll(/`(\/admin\/backups[^`?#\s]*)/g)) {
        if (route.includes("<")) {
          continue; // a pattern such as /admin/backups/<section>
        }
        expect(served.has(route), `${file} names ${route}`).toBe(true);
      }
    }
    expect(readSkill("ui-backups")).toContain("`/admin/backups/restore/chosen`");
  });

  it("is reachable from the Admin router, the sitemap and heal", () => {
    const backupsRow = (file: string) =>
      readFileSync(path.join(ASSETS, file), "utf8")
        .split("\n")
        .find((line) => line.startsWith("| Backups (`/admin/backups`)"));
    expect(backupsRow("skill-data/ui-admin/SKILL.md")).toContain("`backup-router`");
    expect(backupsRow("skills/ui-assistant-sitemap/SKILL.md")).toContain("`backup-router`");
    expect(readFileSync(path.join(ASSETS, "skills/heal/SKILL.md"), "utf8")).toContain("| `backup-restore` |");
  });
});
