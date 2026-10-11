/**
 * web_core's schema modules (`src/types/`) build every schema at their top level (`export const X = z.object(...)`),
 * and the bundler keeps a construction nothing reads, since it cannot tell that a zod builder has no side effects: the
 * cards chunk carried the schemas the cards never use (a component's common props, a function's envelope, the
 * surface, a function's response), each with its long description. Build only, as json-schema-stub-plugin.ts: each
 * top-level construction there is wrapped in a thunk marked pure and called where it stood, so a schema that is read
 * is built exactly as before and in the same order, and one that is not leaves the chunk (lane cards-chart, which
 * made the room the Chart needed; pure-schemas-plugin.test.ts holds the transform).
 */
import type { Plugin } from "vite";

/** web_core's schema modules, wherever the package is installed. */
const SCHEMAS = /[\\/]@a2ui[\\/]web_core[\\/]src[\\/]types[\\/][^\\/]+\.js$/;

type Located = { type: string; start: number; end: number };
type Statement = Located & { declaration?: Statement | null; declarations?: Array<{ init?: Located | null }> };

/** `code` with each top-level `const` initialised by a call wrapped in a pure thunk; `parse` is the bundler's parser. */
export function markSchemasPure(code: string, parse: (code: string) => { body: unknown[] }): string {
  const edits: Array<[number, string]> = [];
  for (const statement of parse(code).body as Statement[]) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const { init } of declaration.declarations ?? []) {
      if (init?.type === "CallExpression") edits.push([init.start, "/* @__PURE__ */ (() => "], [init.end, ")()"]);
    }
  }
  let out = code;
  for (const [at, text] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, at) + text + out.slice(at);
  return out;
}

export function pureSchemas(): Plugin {
  return {
    name: "ui-cards-pure-schemas",
    apply: "build",
    transform(code, id) {
      return SCHEMAS.test(id) ? { code: markSchemasPure(code, (source) => this.parse(source)), map: null } : null;
    },
  };
}
