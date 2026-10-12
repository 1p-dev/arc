/**
 * The build's half of host/json-schema-stub.ts: web_core's catalogue schema generator (`catalog/schema_generator.js`),
 * imported by the catalogue class for its `catalogSchema` getter, is the stub in the build. It took
 * `zod-to-json-schema` out of the cards chunk (about 6.7 KB gzip; lane cards-fan-motion-2), and the generator itself
 * after it (its ref and description rewriting and the three versions' standard definitions, about 1.5 KB gzip; lane
 * cards-phone-deck). Build only: the dev server and the tests keep the real generator and package, and
 * json-schema-stub.test.tsx holds the cards to the build.
 */
import path from "node:path";
import type { Plugin } from "vite";

/** web_core's `catalog/schema_generator.js`, wherever the package is installed. */
const GENERATOR = /[\\/]@a2ui[\\/]web_core[\\/]src[\\/]catalog[\\/]schema_generator\.js$/;
/** A module of web_core's, wherever the package is installed. */
const WEB_CORE = /[\\/]@a2ui[\\/]web_core[\\/]src[\\/]/;

export const JSON_SCHEMA_STUB = path.resolve(__dirname, "../json-schema-stub.ts");

export function jsonSchemaStub(): Plugin {
  return {
    name: "ui-cards-json-schema-stub",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      // A relative import of the generator from inside web_core (the catalogue class, the message processor), read with
      // forward slashes so a Windows path resolves as well.
      if (importer === undefined || !source.startsWith(".") || !WEB_CORE.test(importer)) return null;
      const from = importer.replace(/\\/g, "/");
      return GENERATOR.test(path.posix.join(path.posix.dirname(from), source)) ? JSON_SCHEMA_STUB : null;
    },
  };
}
