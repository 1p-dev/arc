import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readInboundMediaNoteCutover, recordInboundMediaNoteCutover } from "./inbound-media-note-cutover.js";

describe("the inbound media note cut-over", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "note-cutover-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("is unknown until the gateway records it, so nothing is read back", () => {
    expect(readInboundMediaNoteCutover()).toBeUndefined();
  });

  it("keeps the first start's moment through every later start", () => {
    recordInboundMediaNoteCutover(1_000);
    recordInboundMediaNoteCutover(2_000);

    expect(readInboundMediaNoteCutover()).toBe(1_000);
    expect(fs.readdirSync(stateDir)).toEqual(["inbound-media-note-cutover.json"]);
  });

  it("treats an unreadable record as none", () => {
    fs.writeFileSync(path.join(stateDir, "inbound-media-note-cutover.json"), "{not json");
    expect(readInboundMediaNoteCutover()).toBeUndefined();
  });
});
