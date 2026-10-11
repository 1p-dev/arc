/**
 * What the cards chunk holds in place of `zod-to-json-schema` (22.8 KB minified, about 6.7 KB gzip; lanes perf.md and
 * fan-motion-2.md). `@a2ui/web_core` reaches that package only to generate a catalogue's JSON Schema
 * (`Catalog.catalogSchema` and the message processor's capabilities), and the cards never ask for one: the lean
 * applier (engine.ts) validates and applies with zod alone. The build puts this module in its place for web_core's
 * schema generator alone (gates/json-schema-stub-plugin.ts); the tests import the real package, and
 * json-schema-stub.test.tsx draws every stored card with this module in its place, as the build does.
 */
export function zodToJsonSchema(): never {
  throw new Error("No catalogue JSON Schema in the cards chunk (host/json-schema-stub.ts)");
}
