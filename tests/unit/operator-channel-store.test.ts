import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readOperatorChannelConfig,
  writeOperatorChannelConfig,
  type OperatorChannelConfigPaths,
} from "../../plugin/src/operator-channel-store.js";

let root: string;
let paths: OperatorChannelConfigPaths;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-config-store-"));
  paths = {
    canonical: path.join(root, "state", "operator.json"),
    legacy: path.join(root, "home", ".openclaw", "operator.json"),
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
