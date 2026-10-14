import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it } from "vitest";
import { prepareSessionManagerForRun } from "./session-manager-init.js";

/**
 * A freshly forged agent has no `agents/<id>/sessions/` directory until its
 * first turn writes one. pi's own full-file writer opens the path with no
 * `mkdir`, so the header flush this module added (to close the
 * transcript-not-found window of 2026-08-19..21) threw
 * `ENOENT ... open '<sessionFile>'` on that very first turn, failed the
 * attempt, and started the provider fallback chain with no persisted user turn.
 * Measured on mai 2026-09-04, agent `mtest-f1-helper`.
 */

const created: string[] = [];

function freshSessionFile(withParent: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-session-init-"));
  created.push(root);
  // The shape the runtime resolves for a new agent's first chat.
  const dir = path.join(root, "agents", "mtest-f1-helper", "sessions");
  if (withParent) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, "190f629d-9eae-49f8-bc2e-000000000000.jsonl");
}

describe("prepareSessionManagerForRun on a brand-new agent", () => {
  afterEach(() => {
    for (const root of created.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes the header when the agent's sessions directory does not exist yet", async () => {
    const sessionFile = freshSessionFile(false);
    expect(fs.existsSync(path.dirname(sessionFile))).toBe(false);
    const sessionManager = SessionManager.open(sessionFile);

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile,
      hadSessionFile: false,
      sessionId: "190f629d-9eae-49f8-bc2e-000000000000",
      cwd: path.dirname(sessionFile),
    });

    expect(fs.existsSync(sessionFile)).toBe(true);
    const header = JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n")[0] ?? "{}");
    expect(header).toMatchObject({ type: "session", id: "190f629d-9eae-49f8-bc2e-000000000000" });
  });

  // Control: the same call on an existing directory must be unchanged.
  it("still writes the header when the directory already exists", async () => {
    const sessionFile = freshSessionFile(true);
    const sessionManager = SessionManager.open(sessionFile);

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile,
      hadSessionFile: false,
      sessionId: "190f629d-9eae-49f8-bc2e-111111111111",
      cwd: path.dirname(sessionFile),
    });

    expect(fs.existsSync(sessionFile)).toBe(true);
  });
});
