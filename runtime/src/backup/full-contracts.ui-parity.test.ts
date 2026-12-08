// The backup RPC shapes have two copies with no import path between them: the
// owners here (full-contracts.ts and the workbench modules it builds on) and
// the UI's mirror in ui/src/gateway/backupContracts.ts, which the Backups page
// sends and reads. If the two drift, the page sends a field the runtime drops,
// reads one it never gets, or words a refusal code that no longer exists.
//
// Types are compared structurally from the source with the TypeScript parser:
// every member's name, optionality and (canonically printed) type, every
// literal union's members. Constants and the part-name helpers are compared by
// value, running both implementations over the same inputs. The UI module is
// loaded by a computed path so the runtime's type-check never follows it out of
// the package (TS6059).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import * as runtimeContracts from "./full-contracts.js";
import { SELECTION_KEY_BY_TYPE } from "./manifest.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiMirrorPath = path.resolve(here, "..", "..", "..", "ui", "src", "gateway", "backupContracts.ts");

/** Where each mirrored shape is owned on the runtime side, searched in order. */
const RUNTIME_OWNERS = [
  "full-contracts.ts",
  "manifest.ts",
  "registry.ts",
  "audit.ts",
  "apply-types.ts",
  "import-types.ts",
  "planner.ts",
  path.join("..", "projects", "types.ts"),
].map((file) => path.resolve(here, file));

/**
 * Members the UI deliberately leaves narrower or looser, with the reason. The
 * UI never sends a v6 import plan (the v7 resolution omits it), so it does not
 * mirror the planner's whole plan type.
 */
const ALLOWED_DIFFERENCES: Record<string, string> = {
  "ImportResolution.expectedPlan": "the UI never sends a v6 plan; ImportResolutionV7 omits it",
};

/** Names the UI mirror declares for itself, with no runtime owner. */
const UI_ONLY: ReadonlySet<string> = new Set([]);

type Declaration = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;

interface SourceTable {
  declarations: Map<string, Declaration>;
  constants: Map<string, string>;
}

function readTable(file: string): SourceTable {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const declarations = new Map<string, Declaration>();
  const constants = new Map<string, string>();
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      declarations.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        let init = decl.initializer;
        while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init))) {
          init = init.expression;
        }
        if (ts.isIdentifier(decl.name) && init && (ts.isStringLiteral(init) || ts.isNumericLiteral(init))) {
          constants.set(decl.name.text, ts.isStringLiteral(init) ? JSON.stringify(init.text) : init.text);
        }
      }
    }
  }
  return { declarations, constants };
}

/** A type printed without comments, formatting or member order, so only the shape counts. */
function canonical(node: ts.TypeNode | undefined, table: SourceTable, owner: string, allowed: Set<string>): string {
  if (!node) {
    return "?";
  }
  if (ts.isParenthesizedTypeNode(node)) {
    return canonical(node.type, table, owner, allowed);
  }
  if (ts.isTypeLiteralNode(node)) {
    return members(node.members, table, owner, allowed);
  }
  if (ts.isUnionTypeNode(node)) {
    return node.types
      .map((type) => canonical(type, table, owner, allowed))
      .toSorted()
      .join("|");
  }
  if (ts.isIntersectionTypeNode(node)) {
    return node.types.map((type) => canonical(type, table, owner, allowed)).join("&");
  }
  if (ts.isArrayTypeNode(node)) {
    return `${canonical(node.elementType, table, owner, allowed)}[]`;
  }
  if (ts.isLiteralTypeNode(node)) {
    return ts.isStringLiteral(node.literal) ? JSON.stringify(node.literal.text) : node.literal.getText();
  }
  if (ts.isTypeQueryNode(node)) {
    const name = node.exprName.getText();
    return table.constants.get(name) ?? `typeof ${name}`;
  }
  if (ts.isTypeReferenceNode(node)) {
    const args = node.typeArguments?.map((arg) => canonical(arg, table, owner, allowed)).join(",");
    return `${node.typeName.getText()}${args ? `<${args}>` : ""}`;
  }
  return node.getText().replace(/\s+/g, "");
}

function members(list: ts.NodeArray<ts.TypeElement>, table: SourceTable, owner: string, allowed: Set<string>): string {
  const rows = list
    .filter(ts.isPropertySignature)
    .map((member) => {
      const name = member.name.getText();
      const optional = member.questionToken ? "?" : "";
      const type = allowed.has(`${owner}.${name}`) ? "(allowed)" : canonical(member.type, table, owner, allowed);
      return `${name}${optional}:${type}`;
    })
    .toSorted();
  return `{${rows.join(";")}}`;
}

function shape(declaration: Declaration, table: SourceTable): string {
  const owner = declaration.name.text;
  const allowed = new Set(Object.keys(ALLOWED_DIFFERENCES));
  const params = declaration.typeParameters?.map((param) => param.getText().replace(/\s+/g, "")).join(",") ?? "";
  if (ts.isInterfaceDeclaration(declaration)) {
    const heritage = (declaration.heritageClauses ?? [])
      .flatMap((clause) => clause.types.map((type) => type.getText().replace(/\s+/g, "")))
      .toSorted()
      .join(",");
    return `<${params}>extends(${heritage})${members(declaration.members, table, owner, allowed)}`;
  }
  return `<${params}>${canonical(declaration.type, table, owner, allowed)}`;
}

let ui: SourceTable;
let runtimeTables: SourceTable[];

beforeAll(() => {
  ui = readTable(uiMirrorPath);
  runtimeTables = RUNTIME_OWNERS.map((file) => readTable(file));
});

function runtimeDeclaration(name: string): { declaration: Declaration; table: SourceTable } | null {
  for (const table of runtimeTables) {
    const declaration = table.declarations.get(name);
    if (declaration) {
      return { declaration, table };
    }
  }
  return null;
}

describe("the UI's mirror of the backup RPC shapes", () => {
  it("mirrors a runtime shape under every name it declares", () => {
    const orphans = [...ui.declarations.keys()].filter((name) => !UI_ONLY.has(name) && !runtimeDeclaration(name));
    expect(orphans).toEqual([]);
  });

  it("matches every mirrored shape member for member", () => {
    const drift: string[] = [];
    for (const [name, declaration] of ui.declarations) {
      const owner = runtimeDeclaration(name);
      if (!owner) {
        continue;
      }
      const uiShape = shape(declaration, ui);
      const runtimeShape = shape(owner.declaration, owner.table);
      if (uiShape !== runtimeShape) {
        drift.push(`${name}\n  ui:      ${uiShape}\n  runtime: ${runtimeShape}`);
      }
    }
    expect(drift).toEqual([]);
  });

  it("mirrors every RPC shape the Backups page uses from full-contracts.ts", () => {
    const required = [
      "SelectionMode",
      "Page",
      "PageRequest",
      "ReauthProof",
      "ReauthRefusalCode",
      "PassphraseRefusalCode",
      "UnlockRefusalCode",
      "ExportStartRequest",
      "ExportStartResponse",
      "ExportEstimateRequest",
      "ExportEstimateResponse",
      "ExportStatusResponse",
      "ExportWarning",
      "PreparedPartStatus",
      "ExportCandidatesRequest",
      "ExportCandidatesResponse",
      "ExportCountsRequest",
      "ExportCountsResponse",
      "ExportListRequest",
      "ExportListItem",
      "ExportListResponse",
      "ExportSection",
      "ExportNotesRequest",
      "ExportNote",
      "ExportNotesResponse",
      "AuditListRequest",
      "AuditListItem",
      "AuditListResponse",
      "AuditActionV7",
      "ImportCreateRequest",
      "ImportCreateResponse",
      "ImportStatusResponse",
      "ImportPreviewSummary",
      "PreviewBlocker",
      "PreviewBlockerCode",
      "ImportChatKind",
      "ImportItem",
      "ImportItemsRequest",
      "ImportItemsResponse",
      "ImportResolutionV7",
      "ImportPlanRequest",
      "ImportPlanResponse",
      "ImportApplyRequest",
      "ImportApplyResponse",
      "ImportUnlockRequest",
      "ImportUnlockResponse",
      "ImportGoLiveRequest",
      "ImportGoLiveResponse",
      "FinishChecklistItem",
      "HeldItem",
      "RestoreHold",
      "FreshCheckResult",
      "ManifestSummaryV7",
      "PartHeader",
      "MoveRefusal",
      "MoveRefusalDetail",
      "PullStartRequest",
      "PullStartResponse",
      "PullState",
      "PullStatusResponse",
      "PullConfirmRequest",
      "PullConfirmResponse",
      "MoveIssueRequest",
      "MoveIssueResponse",
      "MoveStatusResponse",
      "MoveAvailabilityResponse",
    ];
    expect(required.filter((name) => !ui.declarations.has(name))).toEqual([]);
  });
});

type UiModule = {
  PART_HEADER_ENTRY: string;
  AGE_FILE_MAGIC: string;
  ROLLING_WINDOW_PARTS: number;
  INSTANCE_ENTITY_TYPE: string;
  INSTANCE_SELECTION_KEY: string;
  MOVE_CODE_PREFIX: string;
  MOVE_CODE_PREFIXES: readonly string[];
  MOVE_CODE_TTL_MS: number;
  MOVE_CODE_MAX_LENGTH: number;
  MIN_BACKUP_PASSPHRASE_LENGTH: number;
  MAX_BACKUP_PASSPHRASE_LENGTH: number;
  EXPORT_WARNINGS_LISTED: number;
  EXPORT_SKIPPED_LISTED: number;
  SELECTION_KEY_BY_TYPE: Record<string, string>;
  formatPartFileName: (exportId: string, partNumber: number, encrypted: boolean) => string;
  parsePartFileName: (name: string) => unknown;
  formatPreparedSetManifestFileName: (exportId: string, encrypted: boolean) => string;
  formatPreparedSetInfoFileName: (exportId: string) => string;
  formatPreparedSetBundleFileName: (exportId: string) => string;
  BUNDLE_INFO_ENTRY: string;
};

describe("the UI's copies of the backup constants and part-name helpers", () => {
  let mirror: UiModule;

  beforeAll(async () => {
    mirror = (await import(/* @vite-ignore */ uiMirrorPath)) as UiModule;
  });

  it("holds the same constants", () => {
    for (const name of [
      "PART_HEADER_ENTRY",
      "AGE_FILE_MAGIC",
      "ROLLING_WINDOW_PARTS",
      "INSTANCE_ENTITY_TYPE",
      "INSTANCE_SELECTION_KEY",
      "MOVE_CODE_PREFIX",
      "MOVE_CODE_TTL_MS",
      "MOVE_CODE_MAX_LENGTH",
      "MIN_BACKUP_PASSPHRASE_LENGTH",
      "MAX_BACKUP_PASSPHRASE_LENGTH",
      "EXPORT_WARNINGS_LISTED",
      "EXPORT_SKIPPED_LISTED",
      "BUNDLE_INFO_ENTRY",
    ] as const) {
      expect(mirror[name], name).toBe((runtimeContracts as Record<string, unknown>)[name]);
    }
    expect(mirror.SELECTION_KEY_BY_TYPE).toEqual(SELECTION_KEY_BY_TYPE);
    // The prefixes a pasted code is taken under, the old build's among them (ruling 45).
    expect(mirror.MOVE_CODE_PREFIXES).toEqual(runtimeContracts.MOVE_CODE_PREFIXES);
  });

  function outcome<T>(run: () => T): { value: T } | { error: string } {
    try {
      return { value: run() };
    } catch (err) {
      return { error: err instanceof Error ? err.message : "thrown" };
    }
  }

  it("names and parses part files the same way", () => {
    const names = [
      "export-abc123-part-001.zip",
      "export-abc123-part-012.zip.age",
      "export-ABC-part-001 (1).zip",
      "export-abc-part-002-3.zip.age",
      "export-abc-part-001.zip (1).age",
      "export-abc-part-001.zip(2).age",
      "export-abc-part-001.zip-1.age",
      "export-abc-part-001.zip (1)",
      "  export-abc-part-1000.zip  ",
      "export-abc-part-000.zip",
      "export-abc-part-01.zip",
      "export-ab_c-part-001.zip",
      "backup.zip",
      "export-abc.master-manifest.json",
    ];
    for (const name of names) {
      expect(
        outcome(() => mirror.parsePartFileName(name)),
        name,
      ).toEqual(outcome(() => runtimeContracts.parsePartFileName(name)));
    }
    const parts: Array<[string, number, boolean]> = [
      ["abc123", 1, false],
      ["abc123", 12, true],
      ["abc", 1000, false],
      ["abc", 0, false],
      ["abc", 1.5, false],
      ["ab/c", 1, false],
      ["", 1, false],
    ];
    for (const [exportId, partNumber, encrypted] of parts) {
      expect(outcome(() => mirror.formatPartFileName(exportId, partNumber, encrypted))).toEqual(
        outcome(() => runtimeContracts.formatPartFileName(exportId, partNumber, encrypted)),
      );
    }
    for (const [exportId, encrypted] of [
      ["abc", false],
      ["abc", true],
      ["a b", false],
    ] as Array<[string, boolean]>) {
      expect(outcome(() => mirror.formatPreparedSetManifestFileName(exportId, encrypted))).toEqual(
        outcome(() => runtimeContracts.formatPreparedSetManifestFileName(exportId, encrypted)),
      );
    }
    for (const exportId of ["abc", "a b", "", "../x"]) {
      expect(outcome(() => mirror.formatPreparedSetInfoFileName(exportId))).toEqual(
        outcome(() => runtimeContracts.formatPreparedSetInfoFileName(exportId)),
      );
      expect(outcome(() => mirror.formatPreparedSetBundleFileName(exportId))).toEqual(
        outcome(() => runtimeContracts.formatPreparedSetBundleFileName(exportId)),
      );
    }
  });
});
