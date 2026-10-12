/**
 * What the cards chunk holds in place of web_core's catalogue schema generator (`catalog/schema_generator.js`) and,
 * through it, `zod-to-json-schema` (22.8 KB minified, about 6.7 KB gzip, lanes perf.md and fan-motion-2.md; the
 * generator's own 5.1 KB minified, about 1.5 KB gzip, lane phone-deck.md). `@a2ui/web_core` reaches the generator only
 * to generate a catalogue's JSON Schema (`Catalog.catalogSchema` and the message processor's capabilities), and the
 * cards never ask for one: the lean applier (engine.ts) validates and applies with zod alone. The build puts this
 * module in its place (gates/json-schema-stub-plugin.ts); the tests import the real generator, and
 * json-schema-stub.test.tsx draws every stored card with this module in its place, as the build does. A build whose
 * web_core imports anything else from the generator fails on the missing export, rather than shipping a stub that
 * answers wrongly.
 */
export function generateCatalogSchema(): never {
  throw new Error("No catalogue JSON Schema in the cards chunk (host/json-schema-stub.ts)");
}
