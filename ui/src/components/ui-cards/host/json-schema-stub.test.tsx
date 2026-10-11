/**
 * The cards chunk is built without zod-to-json-schema (json-schema-stub.ts, gates/json-schema-stub-plugin.ts; lane
 * cards-fan-motion-2): the build hands web_core's catalogue schema generator a stub that throws, so the cards must never
 * ask for a catalogue's JSON Schema. The tests run the real package (vitest does not load the build's plugins), so this
 * file holds the cards to the build: the plugin swaps that one import and nothing else, and every stored card draws
 * without touching `catalogSchema`, the one way into the generator the chunk holds (the message processor, the other,
 * is not in the chunk: eager-graph.test.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./canon";
import type { CardRecord, CardSpec } from "./cardRecord";
import { Engine } from "./engine";
import { JSON_SCHEMA_STUB, jsonSchemaStub } from "./gates/json-schema-stub-plugin";
import { zodToJsonSchema } from "./json-schema-stub";
import { VIEWS } from "./registry";

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");
const WEB_CORE = path.resolve(__dirname, "../../../../node_modules/@a2ui/web_core/src");

type Expected = { ok: true; spec: CardSpec; data: Record<string, unknown> };

const fixtures = fs
  .readdirSync(FIXTURES)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => ({ file, expected: (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: Expected | { ok: false } }).expected }))
  .filter((entry): entry is { file: string; expected: Expected } => entry.expected.ok === true);

function card(file: string, { spec, data }: Expected): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_${file.replace(/\W/g, "")}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A card",
    spec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    answeredEntryId: null,
  };
}

type Resolve = (this: unknown, source: string, importer: string | undefined, options: object) => string | null;
const resolve = (source: string, importer?: string) => (jsonSchemaStub().resolveId as Resolve).call({}, source, importer, {});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the cards chunk without zod-to-json-schema", () => {
  it("gives web_core's schema generator the stub in the build, and leaves every other import alone", () => {
    const generator = path.join(WEB_CORE, "catalog/schema_generator.js");
    // The generator really imports the package, so the swap is not aimed at nothing.
    expect(fs.readFileSync(generator, "utf8")).toMatch(/from ['"]zod-to-json-schema['"]/);
    expect(jsonSchemaStub().apply).toBe("build");
    expect(resolve("zod-to-json-schema", generator)).toBe(JSON_SCHEMA_STUB);
    expect(resolve("zod-to-json-schema", "C:\\easy\\ui\\node_modules\\@a2ui\\web_core\\src\\catalog\\schema_generator.js")).toBe(JSON_SCHEMA_STUB);
    expect(fs.existsSync(JSON_SCHEMA_STUB)).toBe(true);
    // Any other importer of the package, or any other import of the generator, keeps the real one.
    expect(resolve("zod-to-json-schema", path.join(WEB_CORE, "processing/message-processor.js"))).toBeNull();
    expect(resolve("zod-to-json-schema", "/srv/app/node_modules/some-sdk/dist/index.js")).toBeNull();
    expect(resolve("zod-to-json-schema", path.resolve(__dirname, "engine.ts"))).toBeNull();
    expect(resolve("zod-to-json-schema")).toBeNull();
    expect(resolve("zod", generator)).toBeNull();
  });

  it("throws, naming itself, if anything ever asks the stub for a schema", () => {
    expect(() => zodToJsonSchema()).toThrow(/json-schema-stub\.ts/);
  });

  // The catalogue class the engine builds, reached through the engine: only engine.ts imports the package.
  const catalog = Object.getPrototypeOf(new Engine({ catalogueId: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`, views: VIEWS, onAction: () => {} }).catalogue) as { catalogSchema: unknown };

  it("watches the one way into the generator, so the draws below cannot pass by watching the wrong thing", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    const schema = vi.spyOn(catalog, "catalogSchema", "get");
    const engine = new Engine({ catalogueId: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`, views: VIEWS, onAction: () => {} });
    expect(engine.catalogue.catalogSchema).toBeTruthy();
    expect(schema).toHaveBeenCalledTimes(1);
  });

  it.each(fixtures.map((f) => [f.file, f.expected] as const))("draws %s without asking the catalogue for its JSON Schema", (file, expected) => {
    const schema = vi.spyOn(catalog, "catalogSchema", "get");
    const { container, unmount } = render(<UiSurface card={card(file, expected)} onAction={() => {}} readOnly={false} live />);
    expect(container.querySelector('[data-ui-cards="diagnostics"]'), file).toBeNull();
    expect(container.textContent?.length ?? 0, file).toBeGreaterThan(0);
    unmount();
    expect(schema).not.toHaveBeenCalled();
  });
});
