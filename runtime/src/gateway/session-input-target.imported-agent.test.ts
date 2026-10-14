import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateImportedAgentCache } from "../agents/policy/imported-agents.js";
import {
  closeChatCatalogDbForTests,
  recordExternalUserActivity,
  setChatCatalogDbPathForTests,
} from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { ensureImportedAgentSessionRecord } from "./session-input-target.js";

/**
 * The second named door for creating a chat record, and what it will not open.
 *
 * `ensureImportedAgentSessionRecord` exists because a person has a chat with an
 * agent that runs on another instance, and `isAuthorizedSessionAgent` refuses
 * every imported id centrally and rightly: no local session authority can start
 * one. So this one creates the RECORD with the dispatch-authority check
 * deliberately not asked -- and its contract, "its only caller is A2A's own
 * conversation layer", was a docstring with nothing behind it. It would have
 * created a store entry, a transcript binding and a catalogue row for a local
 * agent id or an id naming nothing at all.
 *
 * The harm was bounded -- a chat that can never run -- which is why the review
 * called it fix-soon rather than a blocker. A named door with an unenforced
 * contract is still the wrong kind of door. Found by the independent review of
 * section 02 chunk B (F8).
 */

let root: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

function writeAgents(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(root, "1p.json"), `${JSON.stringify({ agents: { list: agents } })}\n`);
  clearConfigCache();
  invalidateImportedAgentCache();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "imported-agent-record-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  writeAgents([
    { id: "main", default: true },
    { id: "acme-researcher", runtime: { type: "a2a" } },
  ]);
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  clearConfigCache();
  invalidateImportedAgentCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the imported-agent chat record", () => {
  it.each([
    ["a local agent", "agent:main:whatever"],
    ["an id this instance does not know", "agent:not-a-thing:whatever"],
  ])("refuses %s", async (_label, sessionKey) => {
    await expect(ensureImportedAgentSessionRecord({ sessionKey })).rejects.toThrow(
      /imported agent session record unknown agent id/,
    );
  });

  it("creates the record for a registered imported agent", async () => {
    // The control. A guard that refused everything would pass both cases above
    // and leave every person's chat with a connected agent uncreatable.
    //
    // The catalogue row comes first, as it does on the live path: the binding
    // proves the catalogue identity and refuses without one, which is the same
    // order `voice/telephony/chat.ts` uses for a stranger's phone call.
    await recordExternalUserActivity({ sessionKey: "agent:acme-researcher:main", agentId: "acme-researcher" });
    const created = await ensureImportedAgentSessionRecord({ sessionKey: "agent:acme-researcher:main" });

    expect(created.sessionId).toBeTruthy();
    expect(created.sessionKey).toBe("agent:acme-researcher:main");
  });
});
