/**
 * The build's half of host/json-schema-stub.ts: web_core's catalogue schema generator, the one module that imports
 * `zod-to-json-schema`, gets the stub instead, so the package leaves the cards chunk (about 6.7 KB gzip). Build only:
 * the dev server and the tests keep the real package, and json-schema-stub.test.tsx holds the cards to the build.
 */
import path from "node:path";
import type { Plugin } from "vite";

/** web_core's `catalog/schema_generator.js`, wherever the package is installed. */
const GENERATOR = /[\\/]@a2ui[\\/]web_core[\\/]src[\\/]catalog[\\/]schema_generator\.js$/;

export const JSON_SCHEMA_STUB = path.resolve(__dirname, "../json-schema-stub.ts");

export function jsonSchemaStub(): Plugin {
  return {
    name: "ui-cards-json-schema-stub",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      return source === "zod-to-json-schema" && importer !== undefined && GENERATOR.test(importer) ? JSON_SCHEMA_STUB : null;
    },
  };
}
