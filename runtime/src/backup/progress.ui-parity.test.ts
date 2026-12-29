// The backup refusals and blockers are worded twice with no import path between
// them: here, for what an agent reports (`progress.ts`), and in
// ui/src/gateway/backupWords.ts, for what the Backups page shows. If the two
// drift, an agent quotes a sentence the operator cannot find on the page.
//
// The UI module imports through the UI's own path alias, which this package
// does not have, so its tables are read from the source with the TypeScript
// parser rather than by running it.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  importBlockerWords,
  MOVE_REFUSAL_WORDS,
  PREVIEW_BLOCKER_WORDS,
  PREVIEW_ITEM_PROBLEM_WORDS,
} from "./progress.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiWordsPath = path.resolve(here, "..", "..", "..", "ui", "src", "gateway", "backupWords.ts");
const uiSource = ts.createSourceFile(uiWordsPath, readFileSync(uiWordsPath, "utf8"), ts.ScriptTarget.Latest, true);

/** What a top-level constant of the UI module is set to. */
function uiInitializer(name: string): ts.Expression {
  for (const statement of uiSource.statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer) {
        return declaration.initializer;
      }
    }
  }
  throw new Error(`${name} is not a top-level constant of ${path.basename(uiWordsPath)}`);
}

function plainText(node: ts.Expression, label: string): string {
  if (!ts.isStringLiteralLike(node)) {
    throw new Error(`${label} is not a plain string, so this test cannot compare it: ${node.getText()}`);
  }
  return node.text;
}

/** A table of plain sentences, by code. */
function uiTable(name: string): Record<string, string> {
  const table = uiInitializer(name);
  if (!ts.isObjectLiteralExpression(table)) {
    throw new Error(`${name} is not an object literal`);
  }
  return Object.fromEntries(
    table.properties.map((property) => {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
        throw new Error(`${name} has a member this test cannot read: ${property.getText()}`);
      }
      const code = property.name.text;
      return [code, plainText(property.initializer, `${name}.${code}`)];
    }),
  );
}

describe("the runtime's backup words and the Backups page's agree", () => {
  it("words every preview blocker the same", () => {
    expect(PREVIEW_BLOCKER_WORDS).toEqual(uiTable("PREVIEW_BLOCKER_WORDS"));
  });

  it("words every preview item problem the same", () => {
    expect(PREVIEW_ITEM_PROBLEM_WORDS).toEqual(uiTable("PREVIEW_ITEM_PROBLEM_WORDS"));
  });

  it("words every move and pull refusal the same", () => {
    expect(MOVE_REFUSAL_WORDS).toEqual(uiTable("MOVE_REFUSAL_WORDS"));
  });

  it("says a backup that cannot be restored whole as the page does, which adds one sentence", () => {
    const words = importBlockerWords({
      blockers: [{ code: "integrity", detail: { instanceOnly: true } }],
      errorCode: null,
      pullRefusal: null,
      mergeStillPossible: false,
    });
    const page = plainText(uiInitializer("UNRESTORABLE_BACKUP_WORDS"), "UNRESTORABLE_BACKUP_WORDS");
    expect(page).toBe(`${words} Only restore a backup you made.`);
  });
});
