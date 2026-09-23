// The API-key scope vocabulary has two implementations with no import path
// between them: the canon owner here, read by the key store and the key RPCs,
// and the UI copy in ui/src/lib/apiKeyScopes.ts, read by the API keys page that
// offers the harness scopes and tells a harness key from a model key. If the
// two disagree, the page offers a scope the runtime refuses, or files a harness
// key among the model keys. The UI module is loaded by a computed path so the
// runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { API_KEY_SCOPES, API_KEY_SERVICE_SCOPES, isMcpScope, MCP_SCOPES } from "./api-key-scopes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "apiKeyScopes.ts");

type UiModule = {
  API_KEY_SERVICE_SCOPES: readonly string[];
  MCP_SCOPES: readonly string[];
  API_KEY_SCOPES: readonly string[];
  isMcpScope: (value: unknown) => boolean;
  MCP_SCOPE_CHOICES: ReadonlyArray<{ scope: string }>;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the runtime scope vocabulary and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.isMcpScope).toBe("function");
    expect(ui.isMcpScope("mcp.read")).toBe(true);
  });

  it("names the same scopes, in the same families and the same order", () => {
    expect([...ui.API_KEY_SERVICE_SCOPES]).toEqual([...API_KEY_SERVICE_SCOPES]);
    expect([...ui.MCP_SCOPES]).toEqual([...MCP_SCOPES]);
    expect([...ui.API_KEY_SCOPES]).toEqual([...API_KEY_SCOPES]);
  });

  it("tells a harness scope from anything else the same way", () => {
    for (const value of [...API_KEY_SCOPES, "mcp.admin", "MCP.READ", "", undefined, 42]) {
      expect(ui.isMcpScope(value), String(value)).toBe(isMcpScope(value));
    }
  });

  it("offers every harness scope but the owner switch as a choice, and nothing the runtime does not know", () => {
    expect(ui.MCP_SCOPE_CHOICES.map((choice) => choice.scope)).toEqual(
      MCP_SCOPES.filter((scope) => scope !== "mcp.owner"),
    );
  });
});
