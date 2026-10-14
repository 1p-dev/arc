import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const canon = vi.hoisted(() => ({ statePath: vi.fn(), configHomePath: vi.fn() }));

// The double follows the code: the store reaches the canon resolvers
// directly now, not through the `player-one-paths` seam, and a mock of the seam
// would be inert. importOriginal keeps the rest of the canon real. Every case
// below except the path-resolution block passes its paths explicitly, so the
// double is inert for them by design -- the block that uses it says so.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  playerOneStatePath: canon.statePath,
  playerOneConfigHomePath: canon.configHomePath,
}));

import {
  readOperatorChannelConfig,
  resolveOperatorChannelConfigPaths,
  writeOperatorChannelConfig,
  type OperatorChannelConfigPaths,
} from "../../runtime/src/channels/operator/store.js";

let root: string;
let paths: OperatorChannelConfigPaths;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-config-store-"));
  paths = {
    canonical: path.join(root, "state", "operator.json"),
    legacy: path.join(root, "home", ".1p", "operator.json"),
  };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`, "utf8");
}

describe("operator channel config store", () => {
  it("recovers a valid historical config into the resolved state path", () => {
    const legacy = { channels: { telegram: [{ chat_id: "example" }] }, routing: {} };
    writeJson(paths.legacy, legacy);

    expect(readOperatorChannelConfig(paths)).toEqual(legacy);
    expect(JSON.parse(fs.readFileSync(paths.canonical, "utf8"))).toEqual(legacy);
    expect(fs.existsSync(paths.legacy)).toBe(true);
  });

  it("keeps a valid canonical config authoritative", () => {
    const canonical = { channels: { canonical: [{ id: "one" }] }, routing: {} };
    const legacy = { channels: { legacy: [{ id: "two" }] }, routing: {} };
    writeJson(paths.canonical, canonical);
    writeJson(paths.legacy, legacy);

    expect(readOperatorChannelConfig(paths)).toEqual(canonical);
    expect(JSON.parse(fs.readFileSync(paths.legacy, "utf8"))).toEqual(legacy);
  });

  it("falls back to the historical config when the canonical file is malformed", () => {
    const legacy = { channels: {}, routing: { fyi: ["in-app"] } };
    writeJson(paths.legacy, legacy);
    fs.mkdirSync(path.dirname(paths.canonical), { recursive: true });
    fs.writeFileSync(paths.canonical, "{", "utf8");

    expect(readOperatorChannelConfig(paths)).toEqual(legacy);
    expect(fs.readFileSync(paths.canonical, "utf8")).toBe("{");
  });

  it("does not accept an array as an operator config document", () => {
    const legacy = { channels: {}, routing: { fyi: ["in-app"] } };
    writeJson(paths.legacy, legacy);
    writeJson(paths.canonical, []);

    expect(readOperatorChannelConfig(paths)).toEqual(legacy);
    expect(JSON.parse(fs.readFileSync(paths.canonical, "utf8"))).toEqual([]);
  });

  it("writes canonical state and mirrors an existing historical file", async () => {
    writeJson(paths.legacy, { channels: {}, routing: {} });
    const next = { channels: { slack: [{ user_id: "example" }] }, routing: {} };

    await writeOperatorChannelConfig(next, paths);

    expect(JSON.parse(fs.readFileSync(paths.canonical, "utf8"))).toEqual(next);
    expect(JSON.parse(fs.readFileSync(paths.legacy, "utf8"))).toEqual(next);
  });
});

describe("operator channel config paths (D2)", () => {
  it("resolves both copies through the canon resolvers, never a literal path", () => {
    canon.statePath.mockReturnValue("/resolved/state/operator.json");
    canon.configHomePath.mockReturnValue("/resolved/home/operator.json");

    expect(resolveOperatorChannelConfigPaths()).toEqual({
      canonical: "/resolved/state/operator.json",
      legacy: "/resolved/home/operator.json",
    });
    expect(canon.statePath).toHaveBeenCalledWith("operator.json");
    expect(canon.configHomePath).toHaveBeenCalledWith("operator.json");
  });

  it("reads and writes through those resolvers when the caller passes no paths", async () => {
    const canonical = path.join(root, "resolved-state", "operator.json");
    const legacy = path.join(root, "resolved-home", "operator.json");
    canon.statePath.mockReturnValue(canonical);
    canon.configHomePath.mockReturnValue(legacy);

    await writeOperatorChannelConfig({ channels: { telegram: [{ chat_id: "1" }] }, routing: {} });

    expect(fs.existsSync(canonical)).toBe(true);
    expect(readOperatorChannelConfig()).toEqual({
      channels: { telegram: [{ chat_id: "1" }] },
      routing: {},
    });
    // The legacy copy is only mirrored when it already exists.
    expect(fs.existsSync(legacy)).toBe(false);
  });
});

describe("the historical mirror is written only when it already exists (D4)", () => {
  it("skips a legacy file that is not there, and mirrors one that is", async () => {
    await writeOperatorChannelConfig({ channels: {}, routing: {} }, paths);
    expect(fs.existsSync(paths.canonical)).toBe(true);
    expect(fs.existsSync(paths.legacy)).toBe(false);

    // Control: with the legacy file present, the same write DOES mirror -- so
    // the absence above is the existsSync guard and not a broken fixture.
    writeJson(paths.legacy, { channels: {}, routing: {} });
    await writeOperatorChannelConfig(
      { channels: { slack: [{ user_id: "u" }] }, routing: {} },
      paths,
    );
    expect(JSON.parse(fs.readFileSync(paths.legacy, "utf8"))).toEqual({
      channels: { slack: [{ user_id: "u" }] },
      routing: {},
    });
  });
});
