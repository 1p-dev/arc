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

export type DoorWalkInput = {
  /** Source by path relative to the runtime's root (`src/…`, `extensions/…`). */
  files: ReadonlyMap<string, string>;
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

/** The file a specifier names, or undefined for a package outside the runtime. */
export function resolveSpecifier(
  from: string,
  specifier: string,
  files: ReadonlyMap<string, string>,
): string | undefined {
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
  for (const candidate of [`${stem}.ts`, `${stem}.mts`, base, `${stem}/index.ts`]) {
    if (files.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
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

function parseFile(path: string, source: string, files: ReadonlyMap<string, string>): ParsedFile {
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
      const target = resolveSpecifier(path, statement.moduleSpecifier.text, files);
      if (!target) {
        continue;
      }
      if (clause.name) {
        parsed.imports.push({ kind: "named", local: clause.name.text, imported: "default", target });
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
        const target = resolveSpecifier(path, statement.moduleSpecifier.text, files);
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
      const target = resolveSpecifier(path, node.arguments[0].text, files);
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
  const uses: Uses = { identifiers: new Set(), called: new Set(), properties: [], passesTurn: false };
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
  const { files } = input;
  const stopFiles = input.stopFiles ?? new Set<string>();
  const stopAtTurn = input.stopAtTurn ?? true;
  const parsed = new Map<string, ParsedFile>();
  const declUses = new Map<string, Uses[]>();
  for (const [path, source] of files) {
    const file = parseFile(path, source, files);
    parsed.set(path, file);
    declUses.set(
      path,
      file.decls.map((decl) => usesOf(decl.node)),
    );
  }
  const doors = new Map<string, Set<string>>();
  const maxDepth = input.maxDepth ?? Number.POSITIVE_INFINITY;
  const depthOf = new Map<string, number>();
  const addDoor = (file: string, name: string, depth = 0): boolean => {
    if (depth > maxDepth) {
      return false;
    }
    depthOf.set(`${file}#${name}`, Math.min(depth, depthOf.get(`${file}#${name}`) ?? depth));
    const set = doors.get(file) ?? new Set<string>();
    if (set.has(name)) {
      return false;
    }
    set.add(name);
    doors.set(file, set);
    return true;
  };
  const quiet = new Set<string>();
  for (const seed of input.seeds) {
    addDoor(seed.file, seed.name);
    if (seed.handsOn === false) {
      quiet.add(`${seed.file}#${seed.name}`);
    }
  }
  const callers = new Map<string, Set<string>>();
  const turnSetters = new Set<string>();

  /** The door names a module exports, its own and its re-exports' followed, each with the door it ends at. */
  const exportedDoors = (file: string, seen = new Set<string>()): Map<string, string> => {
    const out = new Map<string, string>();
    if (seen.has(file)) {
      return out;
    }
    seen.add(file);
    for (const name of doors.get(file) ?? []) {
      out.set(name, `${file}#${name}`);
    }
    for (const reExport of parsed.get(file)?.reExports ?? []) {
      const inner = exportedDoors(reExport.target, seen);
      if (reExport.names === "star") {
        for (const [name, origin] of inner) {
          if (name !== "default" && !out.has(name)) {
            out.set(name, origin);
          }
        }
      } else {
        for (const [exported, imported] of reExport.names) {
          const origin = inner.get(imported);
          if (origin) {
            out.set(exported, origin);
          }
        }
      }
    }
    return out;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const [path, file] of parsed) {
      const uses = declUses.get(path) ?? [];
      const byIdentifier = new Map<string, string>();
      const byNamespace = new Map<string, Map<string, string>>();
      const byDynamicProperty = new Map<string, string>();
      for (const binding of file.imports) {
        const exported = exportedDoors(binding.target);
        if (exported.size === 0) {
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
            changed = true;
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
                changed = true;
              }
            }
          }
        }
      }
      if (reachedHere.size > 0 && callers.get(path)?.size !== reachedHere.size) {
        callers.set(path, reachedHere);
        changed = true;
      }
    }
  }
  return { callers, doors, turnSetters };
}
