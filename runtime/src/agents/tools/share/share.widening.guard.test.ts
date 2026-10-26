/**
 * The static half of D8 (A44): no module of the `share` tool can reach a
 * widening act except through a card. Read with the TypeScript parser, so a
 * renamed import, a re-export or a namespace import is seen as what it is.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { SHARE_WIDENING_EXPORTS } from "../../../sharing/authority.js";

const folder = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(folder, "..", "..", "..");

function modules(): string[] {
  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".test-helpers.ts"))
    .map((name) => path.join(folder, name));
}

type Import = { from: string; names: string[]; namespace: boolean };

function importsOf(file: string): Import[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: Import[] = [];
  for (const statement of source.statements) {
    if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier) {
      const from = path.resolve(path.dirname(file), (statement.moduleSpecifier as ts.StringLiteral).text);
      const names: string[] = [];
      let namespace = false;
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        namespace = true;
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          names.push((element.propertyName ?? element.name).text);
        }
      }
      if (ts.isExportDeclaration(statement)) {
        if (!statement.exportClause) {
          namespace = true;
        } else if (ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            names.push((element.propertyName ?? element.name).text);
          }
        }
      }
      found.push({ from, names, namespace });
    }
  }
  return found;
}

function exportsAWideningName(moduleFile: string): boolean {
  const candidates = [moduleFile.replace(/\.js$/, ".ts"), `${moduleFile}.ts`];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) {
    return false;
  }
  const text = fs.readFileSync(file, "utf8");
  return SHARE_WIDENING_EXPORTS.some((name) =>
    new RegExp(`export\\s+(async\\s+)?(function|const|let)\\s+${name}\\b`).test(text),
  );
}

describe("the share tool reaches no widening act but through a card (D8, A44)", () => {
  it("reads every module of the tool", () => {
    expect(modules().map((file) => path.basename(file))).toEqual(
      expect.arrayContaining(["index.ts", "widen.ts", "narrow.ts", "send.ts", "read.ts", "context.ts"]),
    );
  });

  it.each(modules().map((file) => [path.basename(file), file]))(
    "%s imports no widening export, not permission-requests/host.ts, and no namespace of a module that exports one",
    (_name, file) => {
      for (const entry of importsOf(file)) {
        const forbidden = entry.names.filter((name) => SHARE_WIDENING_EXPORTS.includes(name));
        expect(forbidden, `${path.basename(file)} imports ${forbidden.join(", ")}`).toEqual([]);
        expect(path.relative(SRC, entry.from)).not.toBe(path.join("permission-requests", "host.js"));
        if (entry.namespace) {
          expect(exportsAWideningName(entry.from), `${path.basename(file)} imports a namespace that widens`).toBe(
            false,
          );
        }
      }
    },
  );
});
