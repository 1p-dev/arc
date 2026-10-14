/**
 * The SDK's copies of the runtime's words, pinned against the runtime's own
 * source.
 *
 * The SDK cannot import the runtime (it ships to browsers; the runtime is a
 * Node server with its own dependency tree), so the runtime's tables are read
 * as text and compared. A refusal added to or renamed in the runtime fails
 * here, rather than reaching a page as an untyped error.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DOOR_REFUSAL_CODES, LIMIT_REFUSAL_CODES } from "../src/errors.js";
import { VISITOR_METADATA_KEY } from "../src/visitor.js";
import { CALLER_METADATA_KEY, PLAYER_ONE_METADATA_KEY, REFUSAL_METADATA_KEY } from "../src/wire.js";

const runtime = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../runtime/src/a2a/${path}`, import.meta.url)), "utf8");

/** The body of `export const NAME = { ... } as const`. */
function constObject(source: string, name: string): string {
  const match = new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\} as const;`).exec(source);
  if (!match?.[1]) throw new Error(`${name} is not where this test expects it`);
  return match[1];
}

function stringConst(source: string, name: string): string {
  const match = new RegExp(`export const ${name} = "([^"]*)";`).exec(source);
  if (!match?.[1]) throw new Error(`${name} is not where this test expects it`);
  return match[1];
}

describe("the refusals match the runtime's tables", () => {
  it("has every limit the open route answers as a message (open/limits.ts)", () => {
    const table = constObject(runtime("open/limits.ts"), "A2A_OPEN_VISITOR_REFUSALS");
    const keys = [...table.matchAll(/^\s*([a-z_]+):/gm)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(0);
    expect([...LIMIT_REFUSAL_CODES].sort()).toEqual(keys.sort());
    expect(REFUSAL_METADATA_KEY).toBe(stringConst(runtime("open/limits.ts"), "A2A_OPEN_VISITOR_REFUSAL_METADATA_KEY"));
  });

  it("has every word the open route's door answers with (http/open-route.ts)", () => {
    const source = runtime("http/open-route.ts");
    const table = constObject(source, "A2A_OPEN_ROUTE_REFUSALS");
    const words = [...table.matchAll(/:\s*"([a-z_]+)"/g)].map((m) => m[1]!);
    // The one word refused outside the table, written at its two call sites.
    const inline = [...source.matchAll(/refuseOpen\(res, \d+, "([a-z_]+)"/g)].map((m) => m[1]!);
    expect(inline).toContain("wrong_origin");
    expect([...DOOR_REFUSAL_CODES].sort()).toEqual([...new Set([...words, ...inline])].sort());
    // And every admission failure collapses to one of them.
    expect(stringConst(runtime("open/admission.ts"), "A2A_OPEN_ADMISSION_WIRE_REFUSAL")).toBe("unknown_open_publication");
  });
});

describe("the metadata keys match the runtime's owners", () => {
  it("declares the caller under the key the route reads (open/caller-declaration.ts)", () => {
    expect(CALLER_METADATA_KEY).toBe(stringConst(runtime("open/caller-declaration.ts"), "A2A_OPEN_CALLER_METADATA_KEY"));
  });

  it("sends the visitor id under the key the route reads (open/visitor-declaration.ts)", () => {
    // That the ids themselves pass the route's check is proved on the
    // platform-tests side, which imports both: unit/web-sdk-visitor-id.test.ts.
    expect(VISITOR_METADATA_KEY).toBe(stringConst(runtime("open/visitor-declaration.ts"), "A2A_OPEN_VISITOR_METADATA_KEY"));
  });

    it("reads who answered under the key the route writes (wire/metadata-key.ts)", () => {
    expect(PLAYER_ONE_METADATA_KEY).toBe(stringConst(runtime("wire/metadata-key.ts"), "A2A_PLAYER_ONE_METADATA_KEY"));
    const author = runtime("wire/reply-author.ts");
    expect(author).toContain('author: { kind: "agent", displayName: publishedAgentName }');
  });
});
