import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import { accountKindOfProfile } from "./model-billing.js";

vi.mock("./auth-profiles/paths.js", () => ({
  resolveAuthStorePathForDisplay: vi.fn(),
}));

/**
 * `models.list` asks how each catalogue row bills, and every answer read and parsed the accounts file again: once per
 * row, 55 times a list on mai (whole-scan audit, row 14). The parse is kept while the file is unchanged.
 */

let dir: string;
let storePath: string;

function write(provider: string): void {
  fs.writeFileSync(
    storePath,
    JSON.stringify({ version: 1, profiles: { [`${provider}:default`]: { type: "api_key", provider } } }),
  );
}

function settle(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5_000);
}

function storeReads(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter((call) => String(call[0]) === storePath).length;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-cache-"));
  storePath = path.join(dir, "auth-profiles.json");
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the display store read", () => {
  it("parses a settled file once for many rows", () => {
    write("openai");
    settle();
    const reads = vi.spyOn(fs, "readFileSync");
    for (let index = 0; index < 10; index += 1) {
      accountKindOfProfile("openai", "openai:default");
    }
    expect(storeReads(reads)).toBe(1);
  });

  it("reads a file changed in the last second every time", () => {
    write("openai");
    const reads = vi.spyOn(fs, "readFileSync");
    for (let index = 0; index < 3; index += 1) {
      accountKindOfProfile("openai", "openai:default");
    }
    expect(storeReads(reads)).toBe(3);
  });

  it("answers from the new file once it changes", () => {
    write("openai");
    settle();
    expect(accountKindOfProfile("openai", "openai:default")).toBeDefined();
    vi.useRealTimers();
    fs.rmSync(storePath);
    write("anthropic");
    settle();
    expect(accountKindOfProfile("openai", "openai:default")).toBeUndefined();
  });
});
