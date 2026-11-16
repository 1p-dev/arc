/**
 * Every tool the runtime builds takes its number, integer and switch fields
 * sent as text, once they are read (`tools/tool-argument-coercion.ts`).
 *
 * The census is the agent tool set as a run builds it, schemas normalised as
 * the provider is sent them: each top-level field whose type is exactly
 * number, integer or boolean is sent as text, read, and put to the runner's
 * own check, which must name none of them. A tool marked TypeBox carries
 * @sinclair/typebox's mark at its root, so the runner's own conversion
 * skipped it and the field was refused before this reading existed. Plugin
 * and gateway-registered tools are stubbed out here; their schemas pass
 * through the same reading.
 */
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { readToolArgumentsAsSchemaTypes } from "./tools/tool-argument-coercion.js";

const TYPEBOX_KIND = Symbol.for("TypeBox.Kind");
const SCALAR_TYPES = new Set(["number", "integer", "boolean"]);

type Field = { name: string; text: string };
type CensusTool = { name: string; description: string; parameters: unknown };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The fields the runner's own check names when given these arguments. */
function fieldsTheRunnerRefuses(tool: CensusTool, args: unknown, names: readonly string[]): string[] {
  try {
    validateToolArguments(
      { name: tool.name, description: tool.description, parameters: tool.parameters as never },
      { type: "toolCall", id: "census", name: tool.name, arguments: args as Record<string, unknown> },
    );
    return [];
  } catch (error) {
    const lines = (error as Error).message.split("\n");
    return names.filter((name) => lines.some((line) => line.startsWith(`  - ${name}:`)));
  }
}

/** Values a field might take, its own constraints first. */
function candidates(schema: Record<string, unknown>): Array<number | boolean> {
  if (schema.type === "boolean") {
    return [true, false];
  }
  const numbers = [
    schema.const,
    ...(Array.isArray(schema.enum) ? schema.enum : []),
    schema.minimum,
    typeof schema.exclusiveMinimum === "number" ? schema.exclusiveMinimum + 1 : undefined,
    schema.maximum,
    typeof schema.exclusiveMaximum === "number" ? schema.exclusiveMaximum - 1 : undefined,
    schema.multipleOf,
    1,
  ];
  return numbers.filter((value): value is number => typeof value === "number");
}

/**
 * The top-level fields typed exactly number, integer or boolean, each with a
 * value the runner takes when it is sent typed, as text. A field none of the
 * candidates satisfies is left out.
 */
function scalarFields(tool: CensusTool): Field[] {
  const properties = asRecord(asRecord(tool.parameters)?.properties) ?? {};
  return Object.entries(properties).flatMap(([name, value]) => {
    const schema = asRecord(value);
    if (!schema || typeof schema.type !== "string" || !SCALAR_TYPES.has(schema.type)) {
      return [];
    }
    const typed = candidates(schema).find(
      (candidate) => fieldsTheRunnerRefuses(tool, { [name]: candidate }, [name]).length === 0,
    );
    return typed === undefined ? [] : [{ name, text: String(typed) }];
  });
}

const tools = createPlayerOneCodingTools({ senderIsOwner: true });
const fieldsByTool = new Map(tools.map((tool) => [tool.name, { tool, fields: scalarFields(tool) }]));
const rows = [...fieldsByTool.values()]
  .filter(({ fields }) => fields.length > 0)
  .map(({ tool, fields }): [string, string, string] => [
    tool.name,
    Object.getOwnPropertySymbols(tool.parameters ?? {}).includes(TYPEBOX_KIND) ? "TypeBox" : "JSON Schema",
    fields.map((field) => field.name).join(", "),
  ]);

describe("every tool the runtime builds takes its number, integer and switch fields sent as text", () => {
  it("finds such fields across the tool set", () => {
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter(([, mark]) => mark === "TypeBox").length).toBeGreaterThan(20);
  });

  it.each(rows)("%s (%s): %s", (name) => {
    const entry = fieldsByTool.get(name);
    if (!entry) {
      throw new Error(`no tool ${name}`);
    }
    const names = entry.fields.map((field) => field.name);
    const sent = Object.fromEntries(entry.fields.map((field) => [field.name, field.text]));

    const read = readToolArgumentsAsSchemaTypes(entry.tool.parameters, sent);

    expect(fieldsTheRunnerRefuses(entry.tool, read, names)).toEqual([]);
  });
});
