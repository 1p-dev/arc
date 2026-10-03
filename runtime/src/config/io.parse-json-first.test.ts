import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSON5 from "json5";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfigIO, parseConfigJson5 } from "./io.js";

// The runtime writes the config as JSON, and JSON5's parser is many times
// slower than JSON.parse: on mai one config write and the reload after it
// parsed the 47 KB file about a dozen times inside the event-loop blocks the
// write caused. Config io now parses JSON first and keeps JSON5 for a file a
// person edited by hand.
describe("config io parses JSON first", () => {
  let home = "";
  const silent = { warn: () => {}, error: () => {} };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "easy-config-json-first-"));
    await fs.mkdir(path.join(home, ".openclaw"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function readWith(raw: string) {
    await fs.writeFile(path.join(home, ".openclaw", "openclaw.json"), raw, "utf-8");
    const io = createConfigIO({ env: {} as NodeJS.ProcessEnv, homedir: () => home, logger: silent });
    return io.readConfigFileSnapshot();
  }

  it("reads a JSON config without JSON5's parser", async () => {
    const json5Parse = vi.spyOn(JSON5, "parse");
    const snapshot = await readWith(JSON.stringify({ gateway: { port: 18789 } }, null, 2));
    expect(snapshot.valid).toBe(true);
    expect(snapshot.config.gateway?.port).toBe(18789);
    expect(json5Parse).not.toHaveBeenCalled();
  });

  it("still reads a hand-edited JSON5 config", async () => {
    const json5Parse = vi.spyOn(JSON5, "parse");
    const snapshot = await readWith("{\n  // the port\n  gateway: { port: 18790, },\n}\n");
    expect(snapshot.valid).toBe(true);
    expect(snapshot.config.gateway?.port).toBe(18790);
    expect(json5Parse).toHaveBeenCalled();
  });

  it("reports an unreadable file with JSON5's error, as before", () => {
    const parsed = parseConfigJson5("{ gateway: { port: }");
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toMatch(/^SyntaxError: JSON5: /);
    // A key named __proto__ is data, not a prototype.
    const proto = parseConfigJson5('{"__proto__": {"polluted": true}}');
    expect(proto.ok && Object.getPrototypeOf(proto.parsed)).toBe(Object.prototype);
  });
});
