import ts from "typescript";

/**
 * Who reaches a key door, by exported symbol (T-1207, "Other people's use covers side calls"). Used by
 * `src/agents/providers/side-call-turn-context.guard.test.ts`.
 *
 * A file IMPORTING a door's module is not a caller: barrels import half the tree. A caller is a file that USES a door
 * symbol, or a helper symbol that uses one, by any of the roads a module can take to it:
 *
 * - a named import, renamed or not (`import { resolveProviderAccess as access }`);
 * - a namespace import (`import * as pa from …; pa.resolveProviderAccess(…)`);
 * - a dynamic import, destructured or read as a property (`const { f } = await import(…)`, `(await import(…)).f`), the
 *   lazy method's road too (`createLazyRuntimeMethod(load, (r) => r.f)`);
 * - a re-export, renamed or star (`export { f as g } from …`, `export * from …`), any number of files away;
 * - an extension's package specifier (`player-one/plugin-sdk/<subpath>`);
 * - a value handed on (`const f = resolveApiKeyForProvider`).
 *
 * A HELPER IS A DOOR TOO: an exported declaration of a file that uses a door (directly, or through a local declaration
 * of its own) becomes a door, and the walk goes on from it, so a file that reaches a door two helpers away is a caller in
 * its own right. Being listed stops nothing. Only a file that ENTERS the turn scope itself (`stopFiles`: a run, the
 * agent tool door) hands no door on: whatever calls it is judged by the turn it enters.
 *
 * Type positions are not uses (`typeof resolveVoiceCallConnections`), and comments are not code.
 */

/**
 * A door. `handsOn: false` for one whose callers are listed but whose use passes no door on: it has no turn to judge
 * (`resolveApiKeyForProfile`, a named account's key with no switch at all, kept from extensions by the guard).
 */
export type DoorSeed = { file: string; name: string; handsOn?: boolean };

export type DoorTreeIndex = {
  readonly files: ReadonlyMap<string, string>;
  readonly referrersOf: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unresolvedCandidates: ReadonlyMap<string, ReadonlySet<string>>;
  readonly parsedCache: Map<string, ParsedFile>;
  readonly declUsesCache: Map<string, Uses[]>;
};

export type DoorWalkInput = (
  | {
      /** Source by path relative to the runtime's root (`src/…`, `extensions/…`). */
      files: ReadonlyMap<string, string>;
      index?: undefined;
      overlay?: undefined;
    }
  | {
      /** Pre-indexed tree built once by `createDoorTreeIndex` and shared across walks and plant overlays. */
      index: DoorTreeIndex;
      /** Optional added or replaced files layered over `index` without mutating it. */
      overlay?: ReadonlyMap<string, string>;
      files?: undefined;
    }
) & {
  seeds: readonly DoorSeed[];
  /** Files that enter the turn scope themselves: their exports hand no door on. */
  stopFiles?: ReadonlySet<string>;
  /**
   * Whether a declaration that sets the turn hands no door on (the default). Off for the widener walk, whose doors ARE
   * the ways of setting a turn: a helper around `runInTurnUseScope` is a widener, and so are its callers.
   */
  stopAtTurn?: boolean;
  /**
   * How many helpers deep a door is handed on (unbounded by default). 1 finds the seeds' callers and the callers of a
   * helper that calls a seed directly: the extension check of the widener walk, where deeper is the reply pipeline.
   */
  maxDepth?: number;
};

export type DoorWalk = {
  /** Each file that uses a door, with the door symbols it uses (as `file#name`). */
  callers: Map<string, Set<string>>;
  /** Every door symbol, seeds and derived helpers, by file. */
  doors: Map<string, Set<string>>;
  /**
   * Exported declarations (`file#name`) that call a door for NO turn (`OUTSIDE_ANY_TURN`, `runOutsideAnyTurn`), or call
   * such a declaration of their own file: each hands its caller what it took for no turn, leaving the caller's run behind,
   * so the guard requires it to be a seed (its callers listed, no extension) or says why what it returns is no key.
   */
  turnSetters: Set<string>;
};

type ImportBinding =
  | { kind: "named"; local: string; imported: string; target: string }
  | { kind: "namespace"; local: string; target: string }
  | { kind: "dynamic"; target: string };

type ReExport = { target: string; names: Map<string, string> | "star" };

/** One top-level statement: its declared names (none for a bare statement or an export default expression). */
type TopDecl = { names: string[]; node: ts.Node; isDefault: boolean };

type ParsedFile = {
  imports: ImportBinding[];
  reExports: ReExport[];
  /** Local name -> the names it is exported under. */
  localExports: Map<string, string[]>;
  decls: TopDecl[];
};

const SDK_PREFIX = "player-one/plugin-sdk/";

/**
 * What sets the turn a door is asked for, inside the declaration that names it (`agents/turn-use-scope.ts`): entering
 * a run's scope, leaving every turn for the operator's own listing, or saying a call is for no turn.
 */
const SCOPE_ENTRIES = ["runInTurnUseScope", "runOutsideAnyTurn", "OUTSIDE_ANY_TURN"] as const;

/** What says a call is for no turn: a door's key taken under one is the operator's, whoever asked. */
const NO_TURN_ENTRIES = ["runOutsideAnyTurn", "OUTSIDE_ANY_TURN"] as const;

/** The property both doors read the turn from: a declaration that sets it says whose turn the key is for. */
const TURN_PROPERTY = "turnContext";

function specifierCandidates(from: string, specifier: string): string[] | undefined {
  let base: string;
  if (specifier.startsWith(SDK_PREFIX)) {
    base = `src/plugin-sdk/${specifier.slice(SDK_PREFIX.length)}`;
  } else if (specifier.startsWith(".")) {
    const dir = from.split("/").slice(0, -1);
    for (const part of specifier.split("/")) {
      if (part === "..") {
        dir.pop();
      } else if (part !== ".") {
        dir.push(part);
      }
    }
    base = dir.join("/");
  } else {
    return undefined;
  }
  const stem = base.replace(/\.(?:js|ts|mjs|mts)$/, "");
  return [`${stem}.ts`, `${stem}.mts`, base, `${stem}/index.ts`];
}

function resolveSpecifierWith(from: string, specifier: string, hasFile: (file: string) => boolean): string | undefined {
  const candidates = specifierCandidates(from, specifier);
  if (!candidates) {
    return undefined;
  }
  for (const candidate of candidates) {
    if (hasFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** The file a specifier names, or undefined for a package outside the runtime. */
export function resolveSpecifier(
  from: string,
  specifier: string,
  files: ReadonlyMap<string, string>,
): string | undefined {
  return resolveSpecifierWith(from, specifier, (candidate) => files.has(candidate));
}

const CANDIDATE_SPECIFIER_RE = /(["'`])((?:\.[^"'`\r\n]*|player-one\/plugin-sdk\/[^"'`\r\n]+))\1/g;
const ESCAPED_SPECIFIER_HINT_RE = /(?:["'`]\\(?:x|u|\.|[\r\n])|(?:from|import)\s*(?:\(\s*)?["'`][^"'`\r\n]*\\)/;

function collectAstSpecifiers(path: string, source: string): string[] {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const specifiers: string[] = [];
  for (const statement of sf.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  const visitDynamic = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);
  return specifiers;
}

function indexFileSpecifiers(
  from: string,
  source: string,
  hasFile: (file: string) => boolean,
  addReferrer: (target: string, referrer: string) => void,
  addUnresolved?: (candidate: string, referrer: string) => void,
): void {
  const record = (specifier: string) => {
    const candidates = specifierCandidates(from, specifier);
    if (!candidates) {
      return;
    }
    for (const candidate of candidates) {
      if (hasFile(candidate)) {
        addReferrer(candidate, from);
        return;
      }
    }
    if (addUnresolved) {
      for (const candidate of candidates) {
        addUnresolved(candidate, from);
      }
    }
  };
  let needsAst = ESCAPED_SPECIFIER_HINT_RE.test(source);
  if (!needsAst) {
    CANDIDATE_SPECIFIER_RE.lastIndex = 0;
    let match = CANDIDATE_SPECIFIER_RE.exec(source);
    while (match !== null) {
      const specifier = match[2];
      if (specifier.includes("\\")) {
        needsAst = true;
        break;
      }
      record(specifier);
      match = CANDIDATE_SPECIFIER_RE.exec(source);
    }
  }
  if (needsAst) {
    for (const specifier of collectAstSpecifiers(from, source)) {
      record(specifier);
    }
  }
}

/**
 * Build a reusable index of a source tree so multiple walks (and single-file plant overlays) share one reverse
 * specifier map and parse ASTs lazily, only for files reached from a seed or door-exporting module.
 */
export function createDoorTreeIndex(files: ReadonlyMap<string, string>): DoorTreeIndex {
  const referrersOf = new Map<string, Set<string>>();
  const unresolvedCandidates = new Map<string, Set<string>>();
  const hasFile = (candidate: string) => files.has(candidate);
  const addReferrer = (target: string, referrer: string) => {
    let set = referrersOf.get(target);
    if (!set) {
      set = new Set<string>();
      referrersOf.set(target, set);
    }
    set.add(referrer);
  };
  const addUnresolved = (candidate: string, referrer: string) => {
    let set = unresolvedCandidates.get(candidate);
    if (!set) {
      set = new Set<string>();
      unresolvedCandidates.set(candidate, set);
    }
    set.add(referrer);
  };
  for (const [file, source] of files) {
    indexFileSpecifiers(file, source, hasFile, addReferrer, addUnresolved);
  }
  return {
    files,
    referrersOf,
    unresolvedCandidates,
    parsedCache: new Map<string, ParsedFile>(),
    declUsesCache: new Map<string, Uses[]>(),
  };
}

function modifierKinds(node: ts.Node): ts.SyntaxKind[] {
  return ((ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined) ?? []).map((modifier) => modifier.kind);
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) {
    return [name.text];
  }
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function parseFile(path: string, source: string, hasFile: (file: string) => boolean): ParsedFile {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const parsed: ParsedFile = { imports: [], reExports: [], localExports: new Map(), decls: [] };
  const addLocalExport = (local: string, exported: string) => {
    parsed.localExports.set(local, [...(parsed.localExports.get(local) ?? []), exported]);
  };
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly || !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue;
      }
      const target = resolveSpecifierWith(path, statement.moduleSpecifier.text, hasFile);
      if (!target) {
        continue;
      }
      if (clause.name) {
        parsed.imports.push({
          kind: "named",
          local: clause.name.text,
          imported: "default",
          target,
        });
      }
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        parsed.imports.push({ kind: "namespace", local: bindings.name.text, target });
      } else if (bindings) {
        for (const element of bindings.elements) {
          if (!element.isTypeOnly) {
            parsed.imports.push({
              kind: "named",
              local: element.name.text,
              imported: (element.propertyName ?? element.name).text,
              target,
            });
          }
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) {
        continue;
      }
      const clause = statement.exportClause;
      if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        const target = resolveSpecifierWith(path, statement.moduleSpecifier.text, hasFile);
        if (!target) {
          continue;
        }
        if (!clause || ts.isNamespaceExport(clause)) {
          parsed.reExports.push({ target, names: "star" });
        } else {
          const names = new Map<string, string>();
          for (const element of clause.elements) {
            if (!element.isTypeOnly) {
              names.set(element.name.text, (element.propertyName ?? element.name).text);
            }
          }
          parsed.reExports.push({ target, names });
        }
      } else if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          if (!element.isTypeOnly) {
            addLocalExport((element.propertyName ?? element.name).text, element.name.text);
          }
        }
      }
      continue;
    }
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      parsed.decls.push({ names: [], node: statement, isDefault: true });
      if (ts.isIdentifier(statement.expression)) {
        addLocalExport(statement.expression.text, "default");
      }
      continue;
    }
    const kinds = modifierKinds(statement);
    const exported = kinds.includes(ts.SyntaxKind.ExportKeyword);
    const isDefault = exported && kinds.includes(ts.SyntaxKind.DefaultKeyword);
    let names: string[] = [];
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      names = statement.name ? [statement.name.text] : [];
    } else if (ts.isVariableStatement(statement)) {
      names = statement.declarationList.declarations.flatMap((declaration) => bindingNames(declaration.name));
    }
    parsed.decls.push({ names, node: statement, isDefault });
    if (exported && !isDefault) {
      for (const name of names) {
        addLocalExport(name, name);
      }
    }
  }
  const visitDynamic = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const target = resolveSpecifierWith(path, node.arguments[0].text, hasFile);
      if (target) {
        parsed.imports.push({ kind: "dynamic", target });
      }
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);
  return parsed;
}

/** What one declaration names in value positions: identifiers, property names read, names destructured. */
type Uses = {
  identifiers: Set<string>;
  /** The identifiers called (`f(…)`, `await f(…)`): a door handed on as a value marks the file, not its exports. */
  called: Set<string>;
  properties: Array<{ object?: string; name: string; called: boolean }>;
  /** The declaration hands a door the turn itself: an object literal with a `turnContext` property. */
  passesTurn: boolean;
};

function isOwnName(identifier: ts.Identifier): boolean {
  const parent = identifier.parent;
  if (!parent) {
    return false;
  }
  return (
    ((ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isEnumMember(parent)) &&
      parent.name === identifier) ||
    ts.isLabeledStatement(parent)
  );
}

function usesOf(node: ts.Node): Uses {
  const uses: Uses = {
    identifiers: new Set(),
    called: new Set(),
    properties: [],
    passesTurn: false,
  };
  const isCallee = (expression: ts.Node): boolean => {
    let child = expression;
    let parent = child.parent;
    while (
      parent &&
      (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent))
    ) {
      child = parent;
      parent = child.parent;
    }
    return parent !== undefined && ts.isCallExpression(parent) && parent.expression === child;
  };
  const visit = (current: ts.Node) => {
    if (ts.isTypeNode(current) || ts.isInterfaceDeclaration(current) || ts.isTypeAliasDeclaration(current)) {
      return;
    }
    if (ts.isPropertyAccessExpression(current)) {
      uses.properties.push({
        ...(ts.isIdentifier(current.expression) ? { object: current.expression.text } : {}),
        name: current.name.text,
        called: isCallee(current),
      });
      visit(current.expression);
      return;
    }
    if (ts.isElementAccessExpression(current) && ts.isStringLiteralLike(current.argumentExpression)) {
      uses.properties.push({
        ...(ts.isIdentifier(current.expression) ? { object: current.expression.text } : {}),
        name: current.argumentExpression.text,
        called: isCallee(current),
      });
    }
    if (ts.isBindingElement(current)) {
      // `const { f } = await import(…)`, `const { f: g } = …`: the property name read.
      const property = current.propertyName ?? current.name;
      if (ts.isIdentifier(property) || ts.isStringLiteralLike(property)) {
        // Taken out to be called by its local name: read as a call.
        uses.properties.push({ name: property.text, called: true });
      }
      if (current.initializer) {
        visit(current.initializer);
      }
      if (!ts.isIdentifier(current.name)) {
        // A nested pattern (`const [{ a }, { f }] = await Promise.all([import(…), import(…)])`): its names are read too.
        visit(current.name);
      }
      return;
    }
    if (ts.isShorthandPropertyAssignment(current)) {
      uses.identifiers.add(current.name.text);
      if (current.name.text === TURN_PROPERTY) {
        uses.passesTurn = true;
      }
      return;
    }
    if (
      ts.isPropertyAssignment(current) &&
      (ts.isIdentifier(current.name) || ts.isStringLiteralLike(current.name)) &&
      current.name.text === TURN_PROPERTY
    ) {
      uses.passesTurn = true;
    }
    if (ts.isIdentifier(current)) {
      if (!isOwnName(current)) {
        uses.identifiers.add(current.text);
        if (isCallee(current)) {
          uses.called.add(current.text);
        }
      }
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return uses;
}

export function walkDoorCallers(input: DoorWalkInput): DoorWalk {
  const base = input.index ?? createDoorTreeIndex(input.files);
  const overlay = input.index ? input.overlay : undefined;
  const stopFiles = input.stopFiles ?? new Set<string>();
  const stopAtTurn = input.stopAtTurn ?? true;
  const maxDepth = input.maxDepth ?? Number.POSITIVE_INFINITY;

  const hasFile = overlay?.size
    ? (file: string) => overlay.has(file) || base.files.has(file)
    : (file: string) => base.files.has(file);
  const getSource = overlay?.size
    ? (file: string) => overlay.get(file) ?? base.files.get(file)
    : (file: string) => base.files.get(file);

  let invalidated: Set<string> | undefined;
  let extraReferrersOf: Map<string, Set<string>> | undefined;
  let localParsed: Map<string, ParsedFile> | undefined;
  let localDeclUses: Map<string, Uses[]> | undefined;
  if (overlay && overlay.size > 0) {
    const invalidatedSet = new Set<string>();
    for (const file of overlay.keys()) {
      invalidatedSet.add(file);
      for (const referrer of base.unresolvedCandidates.get(file) ?? []) {
        invalidatedSet.add(referrer);
      }
    }
    const extraRefs = new Map<string, Set<string>>();
    const addExtraReferrer = (target: string, referrer: string) => {
      let set = extraRefs.get(target);
      if (!set) {
        set = new Set<string>();
        extraRefs.set(target, set);
      }
      set.add(referrer);
    };
    for (const file of invalidatedSet) {
      const source = getSource(file);
      if (source !== undefined) {
        indexFileSpecifiers(file, source, hasFile, addExtraReferrer);
      }
    }
    invalidated = invalidatedSet;
    extraReferrersOf = extraRefs;
    localParsed = new Map<string, ParsedFile>();
    localDeclUses = new Map<string, Uses[]>();
  }

  const getParsed = (file: string): ParsedFile | undefined => {
    if (!hasFile(file)) {
      return undefined;
    }
    const cache = invalidated?.has(file) && localParsed ? localParsed : base.parsedCache;
    let parsed = cache.get(file);
    if (!parsed) {
      const source = getSource(file);
      if (source === undefined) {
        return undefined;
      }
      parsed = parseFile(file, source, hasFile);
      cache.set(file, parsed);
    }
    return parsed;
  };

  const getDeclUses = (file: string, parsed: ParsedFile): Uses[] => {
    const cache = invalidated?.has(file) && localDeclUses ? localDeclUses : base.declUsesCache;
    let uses = cache.get(file);
    if (!uses) {
      uses = parsed.decls.map((decl) => usesOf(decl.node));
      cache.set(file, uses);
    }
    return uses;
  };

  const doors = new Map<string, Set<string>>();
  const depthOf = new Map<string, number>();
  const addDoor = (file: string, name: string, depth = 0): boolean => {
    if (depth > maxDepth) {
      return false;
    }
    const key = `${file}#${name}`;
    const prevDepth = depthOf.get(key);
    const nextDepth = prevDepth === undefined ? depth : Math.min(depth, prevDepth);
    depthOf.set(key, nextDepth);
    const set = doors.get(file) ?? new Set<string>();
    const isNew = !set.has(name);
    if (isNew) {
      set.add(name);
      doors.set(file, set);
    }
    return isNew || (prevDepth !== undefined && nextDepth < prevDepth);
  };

  const quiet = new Set<string>();
  const callers = new Map<string, Set<string>>();
  const turnSetters = new Set<string>();
  const exportedByFile = new Map<string, Map<string, string>>();
  const exportedDepths = new Map<string, Map<string, number>>();
  const reExportQueue: string[] = [];
  const inReExportQueue = new Set<string>();
  const evalQueue: string[] = [];
  const inEvalQueue = new Set<string>();

  const enqueueReExport = (file: string) => {
    if (!inReExportQueue.has(file)) {
      inReExportQueue.add(file);
      reExportQueue.push(file);
    }
  };
  const enqueueEval = (file: string) => {
    if (!inEvalQueue.has(file)) {
      inEvalQueue.add(file);
      evalQueue.push(file);
    }
  };

  for (const seed of input.seeds) {
    if (addDoor(seed.file, seed.name) && hasFile(seed.file)) {
      enqueueReExport(seed.file);
      enqueueEval(seed.file);
    }
    if (seed.handsOn === false) {
      quiet.add(`${seed.file}#${seed.name}`);
    }
  }

  while (reExportQueue.length > 0 || evalQueue.length > 0) {
    while (reExportQueue.length > 0) {
      const file = reExportQueue.pop();
      if (file === undefined) {
        break;
      }
      inReExportQueue.delete(file);
      const parsed = getParsed(file);
      if (!parsed) {
        continue;
      }
      const next = new Map<string, string>();
      for (const name of doors.get(file) ?? []) {
        next.set(name, `${file}#${name}`);
      }
      for (const reExport of parsed.reExports) {
        const inner = exportedByFile.get(reExport.target);
        if (!inner || inner.size === 0) {
          continue;
        }
        if (reExport.names === "star") {
          for (const [name, origin] of inner) {
            if (name !== "default" && !next.has(name)) {
              next.set(name, origin);
            }
          }
        } else {
          for (const [exported, imported] of reExport.names) {
            const origin = inner.get(imported);
            if (origin) {
              next.set(exported, origin);
            }
          }
        }
      }
      const prev = exportedByFile.get(file);
      if (next.size === 0 && !prev) {
        continue;
      }
      const prevDepths = exportedDepths.get(file);
      let changed = !prev || prev.size !== next.size;
      if (!changed && prev) {
        for (const [name, origin] of next) {
          if (prev.get(name) !== origin || prevDepths?.get(name) !== depthOf.get(origin)) {
            changed = true;
            break;
          }
        }
      }
      if (!changed) {
        continue;
      }
      exportedByFile.set(file, next);
      const nextDepths = new Map<string, number>();
      for (const [name, origin] of next) {
        const depth = depthOf.get(origin);
        if (depth !== undefined) {
          nextDepths.set(name, depth);
        }
      }
      exportedDepths.set(file, nextDepths);

      const notifyReferrer = (referrer: string) => {
        const refParsed = getParsed(referrer);
        if (!refParsed) {
          return;
        }
        if (refParsed.reExports.some((reExport) => reExport.target === file)) {
          enqueueReExport(referrer);
        }
        if (
          refParsed.imports.some(
            (binding) => binding.target === file && (binding.kind !== "named" || next.has(binding.imported)),
          )
        ) {
          enqueueEval(referrer);
        }
      };
      for (const referrer of base.referrersOf.get(file) ?? []) {
        notifyReferrer(referrer);
      }
      if (extraReferrersOf) {
        for (const referrer of extraReferrersOf.get(file) ?? []) {
          notifyReferrer(referrer);
        }
      }
    }

    const path = evalQueue.pop();
    if (path === undefined) {
      break;
    }
    inEvalQueue.delete(path);
    const file = getParsed(path);
    if (!file) {
      continue;
    }
    const byIdentifier = new Map<string, string>();
    const byNamespace = new Map<string, Map<string, string>>();
    const byDynamicProperty = new Map<string, string>();
    for (const binding of file.imports) {
      const exported = exportedByFile.get(binding.target);
      if (!exported || exported.size === 0) {
        continue;
      }
      if (binding.kind === "named") {
        const origin = exported.get(binding.imported);
        if (origin) {
          byIdentifier.set(binding.local, origin);
        }
      } else if (binding.kind === "namespace") {
        byNamespace.set(binding.local, exported);
      } else {
        for (const [name, origin] of exported) {
          byDynamicProperty.set(name, origin);
        }
      }
    }
    // A file's own doors (a seed's, a helper's) are reached by its other declarations by name.
    for (const name of doors.get(path) ?? []) {
      byIdentifier.set(name, `${path}#${name}`);
    }
    if (byIdentifier.size === 0 && byNamespace.size === 0 && byDynamicProperty.size === 0) {
      continue;
    }
    const uses = getDeclUses(path, file);
    // A declaration that uses a door, or a tainted declaration of the same file, is tainted: to a fixpoint.
    const tainted = file.decls.map(() => new Set<string>());
    // What a declaration reaches by CALLING a door (or a local declaration that does): only this hands a door on.
    const calls = file.decls.map(() => new Set<string>());
    const setsTurn = file.decls.map(
      (_, index) =>
        stopAtTurn && (SCOPE_ENTRIES.some((entry) => uses[index].identifiers.has(entry)) || uses[index].passesTurn),
    );
    const localTaint = new Map<string, Set<string>>();
    const localCalls = new Map<string, Set<string>>();
    let grew = true;
    while (grew) {
      grew = false;
      file.decls.forEach((decl, index) => {
        const use = uses[index];
        const reached = tainted[index];
        const called = calls[index];
        const before = reached.size + called.size;
        for (const identifier of use.identifiers) {
          if (decl.names.includes(identifier)) {
            continue;
          }
          const isCall = use.called.has(identifier);
          const origin = byIdentifier.get(identifier);
          if (origin) {
            reached.add(origin);
            if (isCall && !quiet.has(origin)) {
              called.add(origin);
            }
          }
          for (const inner of localTaint.get(identifier) ?? []) {
            reached.add(inner);
          }
          for (const inner of localCalls.get(identifier) ?? []) {
            // A local declaration that calls a door, used here at all (called, or handed on as a callback).
            called.add(inner);
          }
        }
        for (const property of use.properties) {
          const namespace = property.object ? byNamespace.get(property.object) : undefined;
          const origin = namespace?.get(property.name) ?? byDynamicProperty.get(property.name);
          if (origin) {
            reached.add(origin);
            if (property.called && !quiet.has(origin)) {
              called.add(origin);
            }
          }
        }
        if (reached.size + called.size > before) {
          grew = true;
          if (!setsTurn[index]) {
            for (const name of decl.names) {
              localTaint.set(name, new Set([...(localTaint.get(name) ?? []), ...reached]));
              localCalls.set(name, new Set([...(localCalls.get(name) ?? []), ...called]));
            }
          }
        }
      });
    }
    // A declaration that sets the turn and calls a door, and any of the file's declarations that uses one: each is a
    // turn setter, whatever it returns.
    if (stopAtTurn) {
      const setterNames = new Set<string>();
      // Whether a declaration calls a door at all, through the file's own declarations too, whatever turn they set.
      const callsDoor = file.decls.map((_, index) => calls[index].size > 0);
      const callerNames = new Set<string>();
      let spread = true;
      while (spread) {
        spread = false;
        file.decls.forEach((decl, index) => {
          if (!callsDoor[index] && [...uses[index].called].some((name) => callerNames.has(name))) {
            callsDoor[index] = true;
          }
          if (callsDoor[index]) {
            for (const name of decl.names) {
              if (!callerNames.has(name)) {
                callerNames.add(name);
                spread = true;
              }
            }
          }
        });
      }
      const isSetter = file.decls.map(
        (_, index) => callsDoor[index] && NO_TURN_ENTRIES.some((entry) => uses[index].identifiers.has(entry)),
      );
      let more = true;
      while (more) {
        more = false;
        file.decls.forEach((decl, index) => {
          if (isSetter[index]) {
            for (const name of decl.names) {
              if (!setterNames.has(name)) {
                setterNames.add(name);
                more = true;
              }
            }
            return;
          }
          if (
            [...uses[index].identifiers].some(
              (identifier) => setterNames.has(identifier) && !decl.names.includes(identifier),
            )
          ) {
            isSetter[index] = true;
            more = true;
          }
        });
      }
      file.decls.forEach((decl, index) => {
        if (!isSetter[index]) {
          return;
        }
        for (const name of decl.names) {
          for (const exported of file.localExports.get(name) ?? []) {
            turnSetters.add(`${path}#${exported}`);
          }
        }
        if (decl.isDefault) {
          turnSetters.add(`${path}#default`);
        }
      });
    }
    const reachedHere = new Set<string>();
    let addedDoor = false;
    file.decls.forEach((decl, index) => {
      const reached = tainted[index];
      if (reached.size === 0) {
        return;
      }
      for (const origin of reached) {
        // A seed's own declarations reaching its own doors do not make the file a caller of itself.
        if (!origin.startsWith(`${path}#`)) {
          reachedHere.add(origin);
        }
      }
      // A declaration that sets the turn itself (enters a run's scope, or leaves every turn for the operator's own
      // listing) hands no door on: whatever calls it is judged by the turn it sets.
      if (stopFiles.has(path) || setsTurn[index] || calls[index].size === 0) {
        return;
      }
      const exportedNames = [
        ...decl.names.flatMap((name) => file.localExports.get(name) ?? []),
        ...(decl.isDefault ? ["default"] : []),
      ];
      const depth = 1 + Math.min(...[...calls[index]].map((origin) => depthOf.get(origin) ?? 0));
      for (const exported of exportedNames) {
        if (addDoor(path, exported, depth)) {
          addedDoor = true;
        }
      }
    });
    // `export { imported as name }` of a door the file imported hands that door on under the new name.
    if (!stopFiles.has(path)) {
      for (const [local, exportedNames] of file.localExports) {
        if (byIdentifier.has(local) && !file.decls.some((decl) => decl.names.includes(local))) {
          const origin = byIdentifier.get(local);
          for (const exported of exportedNames) {
            if (addDoor(path, exported, origin ? (depthOf.get(origin) ?? 0) : 0)) {
              addedDoor = true;
            }
          }
        }
      }
    }
    if (addedDoor) {
      enqueueReExport(path);
      enqueueEval(path);
    }
    if (reachedHere.size > 0 && callers.get(path)?.size !== reachedHere.size) {
      callers.set(path, reachedHere);
    }
  }
  return { callers, doors, turnSetters };
}
