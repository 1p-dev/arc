/**
 * What the Sidekick phone apps need from the gateway, held from this side.
 *
 * `sidekick-mobile-contract.json` is a copy of the phones' own list
 * (1p-dev/sidekick-mobile, `core/crates/mobile/tests/fixtures/arc-contract.json`):
 * every method the phone engine calls with the params it sends, the fields
 * it reads back, and the events it listens to. The engine checks the same
 * list against this source and against a live instance; this test makes a
 * gateway change that would break the phones fail here first.
 *
 * An entry with `when` is a feature the phones use only where the gateway
 * says so (`auth.renew` behind `signIn.platformToken` on gateway-status); this
 * gateway offers every one of them, so they are held here like the rest.
 *
 * The copy holds everything in the phones' list. It adds one thing: the
 * `schema` and `note` of `cron.list`, which theirs does not name. Without a
 * schema only the method's name is checked, so keep both when the list is
 * copied again. It also holds one `push.register` send with `callKey`, until
 * theirs does. What the operator's Inbox answers with is held in
 * `sidekick-mobile-contract.inbox.test.ts`.
 *
 * The protocol changes only by adding. If this fails, the change breaks
 * phones already in people's hands: keep the old shape beside the new one,
 * or agree the change with the phone engine and update both copies of the
 * list in the same week.
 */
import AjvPkg from "ajv";
import { describe, expect, it } from "vitest";
import { ProtocolSchemas } from "./protocol/schema.js";
import { GATEWAY_EVENTS, listGatewayMethods } from "./server-methods-list.js";
import { coreGatewayHandlers } from "./server-methods.js";
import contract from "./sidekick-mobile-contract.json" with { type: "json" };

type Entry = {
  method: string;
  schema?: string;
  result_schema?: string;
  sends: Record<string, unknown>[];
  reads: string[];
  when?: string;
};
type EventEntry = { event: string; schema?: string; reads: string[] };

const methods = contract.methods as Entry[];
const events = contract.events as EventEntry[];
const schemas = ProtocolSchemas as Record<string, unknown>;
const ajv = new (AjvPkg as unknown as new (opts?: object) => import("ajv").default)({
  allErrors: true,
  strict: false,
});

type Schema = {
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
};

/** The schema of the field a dotted path names (`[]` steps into items). */
function fieldSchema(schema: Schema | undefined, path: string[]): Schema | undefined {
  if (!schema) {
    return undefined;
  }
  if (path.length === 0) {
    return schema;
  }
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
    const found = fieldSchema(branch, path);
    if (found) {
      return found;
    }
  }
  const [first, ...rest] = path;
  const intoItems = first.endsWith("[]");
  const name = intoItems ? first.slice(0, -2) : first;
  let field = schema.properties?.[name];
  if (field && intoItems) {
    field = field.items ?? field;
  }
  return field ? fieldSchema(field, rest) : undefined;
}

function checkReads(where: string, schemaName: string, reads: string[]): string[] {
  const schema = schemas[schemaName] as Schema;
  const problems: string[] = [];
  for (const read of reads) {
    const optional = read.endsWith("?");
    const path = read.replace(/\?$/, "").split(".");
    if (!fieldSchema(schema, path)) {
      problems.push(`${where}: the phones read ${read}, which ${schemaName} does not have`);
    } else if (!optional && path.length === 1 && !(schema.required ?? []).includes(path[0])) {
      problems.push(`${where}: the phones need ${read}, which ${schemaName} may leave out`);
    }
  }
  return problems;
}

describe("the Sidekick phone contract", () => {
  const dispatched = new Set([...listGatewayMethods(), ...Object.keys(coreGatewayHandlers)]);
  const advertised = new Set(listGatewayMethods());

  it("keeps every method the phones call, listed in the hello", () => {
    const missing = methods
      .map((entry) => entry.method)
      .filter((method) => method !== "connect")
      .filter((method) => !dispatched.has(method) || !advertised.has(method));
    expect(missing).toEqual([]);
  });

  it("keeps every event the phones listen to", () => {
    const gone = events.map((entry) => entry.event).filter((event) => !GATEWAY_EVENTS.includes(event));
    expect(gone).toEqual([]);
  });

  it("takes the params the phones send, an instance token on the connect frame included", () => {
    const problems: string[] = [];
    for (const entry of methods.filter((candidate) => candidate.schema)) {
      const schema = schemas[entry.schema as string];
      if (!schema) {
        problems.push(`${entry.method}: the schema ${entry.schema} is gone`);
        continue;
      }
      const validate = ajv.compile(schema as object);
      for (const example of entry.sends) {
        if (!validate(example)) {
          problems.push(`${entry.method}: ${ajv.errorsText(validate.errors)} in ${JSON.stringify(example)}`);
        }
      }
    }
    expect(problems).toEqual([]);
    const connect = methods.find((entry) => entry.method === "connect");
    expect(connect?.sends.some((example) => (example.auth as { platformToken?: unknown })?.platformToken)).toBe(true);
    const upload = methods.find((entry) => entry.method === "workspace.files.upload");
    expect(upload?.sends.some((example) => typeof example.baseHash === "string")).toBe(true);
    expect(upload?.sends.some((example) => example.baseHash === null)).toBe(true);
  });

  it("answers and announces with the fields the phones read", () => {
    const problems: string[] = [];
    for (const entry of methods.filter((candidate) => candidate.result_schema)) {
      problems.push(...checkReads(entry.method, entry.result_schema as string, entry.reads));
    }
    for (const entry of events.filter((candidate) => candidate.schema)) {
      problems.push(...checkReads(entry.event, entry.schema as string, entry.reads));
    }
    for (const read of [
      "features.methods",
      "features.events",
      "features.capabilities",
      "server.version",
      "auth.deviceToken",
      "snapshot",
    ]) {
      if (!fieldSchema(schemas.HelloOk as Schema, read.split("."))) {
        problems.push(`hello: the phones read ${read}, which HelloOk does not have`);
      }
    }
    expect(problems).toEqual([]);
  });
});
