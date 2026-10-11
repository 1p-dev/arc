/**
 * The build lets the schemas web_core builds at its top level and the cards never read leave the cards chunk
 * (gates/pure-schemas-plugin.ts; lane cards-chart, about 700 B gzip). The tests run the real package (vitest does not
 * load the build's plugins), so this file holds the transform: each top-level construction becomes a thunk marked pure
 * and called where it stood, a schema built through it is the schema built without it, and the bundler then drops an
 * unread schema and keeps a read one; without the plugin it keeps both, which is why the plugin exists.
 */
import fs from "node:fs";
import path from "node:path";
import { rollup, type Plugin as RollupPlugin } from "rollup";
import { parseAst } from "rollup/parseAst";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { markSchemasPure, pureSchemas } from "./gates/pure-schemas-plugin";

/** web_core's shared schema modules (the package exports them only through its v0.8 alias, so they are read by path). */
const TYPES = path.resolve(__dirname, "../../../../node_modules/@a2ui/web_core/src/types");
const COMMON = path.join(TYPES, "common-types.js");

describe("markSchemasPure", () => {
  it("wraps each top-level const built by a call, exported or not, and leaves every other statement as it was", () => {
    const code = [
      "import { z } from 'zod';",
      "export const A = z.object({ a: z.string() }).describe('a');",
      "const B = markChildRef(z.string(), 'ref');",
      "export const C = A;",
      "export const D = { a: A };",
      "export function f() { const E = z.number(); return E; }",
    ].join("\n");
    expect(markSchemasPure(code, parseAst).split("\n")).toEqual([
      "import { z } from 'zod';",
      "export const A = /* @__PURE__ */ (() => z.object({ a: z.string() }).describe('a'))();",
      "const B = /* @__PURE__ */ (() => markChildRef(z.string(), 'ref'))();",
      "export const C = A;",
      "export const D = { a: A };",
      "export function f() { const E = z.number(); return E; }",
    ]);
  });

  it("builds web_core's common schemas exactly as they are built without it, each one, in the same order", () => {
    // A module run as it stands, its imports handed in (zod and web_core's own helper) and its exports handed back.
    const run = (source: string, imports: Record<string, unknown>) => {
      const names = [...source.matchAll(/^export (?:const|function) (\w+)/gm)].map((match) => match[1]);
      // Its imports and its re-export of helpers.js (a module of its own, not under test here) leave the body.
      const body = source.replace(/^(import |export \* ).*$/gm, "").replace(/^export /gm, "").concat(`\nreturn { ${names.join(", ")} };`);
      return new Function(...Object.keys(imports), body)(...Object.values(imports)) as Record<string, unknown>;
    };
    const { markChildRef } = run(fs.readFileSync(path.join(TYPES, "child-ref-helpers.js"), "utf8"), {});
    const original = fs.readFileSync(COMMON, "utf8");
    const plain = run(original, { z, markChildRef });
    const built = run(markSchemasPure(original, parseAst), { z, markChildRef });
    const shape = (schema: unknown) => JSON.stringify(schema, (key, value) => (typeof value === "function" ? `fn:${key}` : value));
    expect(Object.keys(built)).toEqual(Object.keys(plain));
    expect(Object.keys(plain).length).toBeGreaterThan(15);
    for (const name of Object.keys(plain)) expect(shape(built[name]), name).toBe(shape(plain[name]));
    const action = { event: { name: "approve", context: { week: 2 } } };
    expect((built.ActionSchema as z.ZodTypeAny).safeParse(action).success).toBe(true);
    expect((built.DataBindingSchema as z.ZodTypeAny).safeParse({ path: "/a" }).success).toBe(true);
  });
});

describe("the build with the plugin", () => {
  async function bundle(plugins: RollupPlugin[]): Promise<string> {
    const entry = "\0entry";
    const build = await rollup({
      input: entry,
      external: (id) => id === "zod",
      plugins: [
        { name: "entry", resolveId: (id) => (id === entry ? id : null), load: (id) => (id === entry ? `import { DataBindingSchema } from ${JSON.stringify(COMMON)}; export const keep = DataBindingSchema;` : null) },
        ...plugins,
      ],
      onwarn: () => {},
    });
    const { output } = await build.generate({ format: "es" });
    await build.close();
    return output[0].code;
  }

  it("keeps a schema the cards read and drops the ones they never read; without it, both stay", async () => {
    const unread = ["$defs/FunctionCommon", "$defs/Surface", "$defs/FunctionResponse", "$defs/ComponentCommon"];
    const plain = await bundle([]);
    for (const text of unread) expect(plain, `the control: ${text}`).toContain(text);
    const shaken = await bundle([pureSchemas() as unknown as RollupPlugin]);
    expect(shaken).toContain("$defs/DataBinding");
    for (const text of unread) expect(shaken).not.toContain(text);
    expect(shaken.length).toBeLessThan(plain.length / 2);
  });
});
