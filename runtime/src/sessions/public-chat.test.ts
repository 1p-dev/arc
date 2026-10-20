/**
 * Who may read which chat (`public-chat.ts`), against the real agent registry:
 * a config written to a temporary file, read the way the runtime reads it.
 *
 * The reader is checked before the chat (review of audit item A3, S1): a
 * jailed agent reads only its own chats, fenced, and no ordinary agent's. When
 * the registry cannot be read, every agent counts as jailed, so main keeps to
 * its own chats, fenced, and sees nobody else's (review note N5).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createPublicChatAccess } from "./public-chat.js";

let directory = "";
let configPath = "";
const saved = {
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "public-chat-rule-"));
  configPath = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  invalidateAgentLocalResourcePrincipalCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

function registry(): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      agents: {
        list: [
          { id: "main" },
          { id: "writer" },
          { id: "support", sandbox: { mode: "all" } },
          { id: "kiosk", sandbox: { mode: "all" } },
        ],
      },
    }),
  );
}

const CHATS = {
  main: "agent:main:aa:1",
  writer: "agent:writer:aa:2",
  support: "agent:support:telegram:default:direct:4477",
  kiosk: "agent:kiosk:a2a:77",
};

function accessTable(requesterAgentId: string | null, optIn: boolean) {
  const accessOf = createPublicChatAccess({ requesterAgentId, optIn });
  return Object.fromEntries(Object.entries(CHATS).map(([name, key]) => [name, accessOf(key)]));
}

describe("who may read which chat", () => {
  it("an ordinary agent reads ordinary chats, and public ones only on request, fenced", () => {
    registry();
    expect(accessTable("main", false)).toEqual({
      main: "visible",
      writer: "visible",
      support: "hidden",
      kiosk: "hidden",
    });
    expect(accessTable("main", true)).toEqual({
      main: "visible",
      writer: "visible",
      support: "fenced",
      kiosk: "fenced",
    });
  });

  it("a jailed agent reads its own chats, fenced, and no other chat at all, opt-in or not", () => {
    registry();
    for (const optIn of [false, true]) {
      expect(accessTable("support", optIn)).toEqual({
        main: "hidden",
        writer: "hidden",
        support: "fenced",
        kiosk: "hidden",
      });
    }
  });

  it("a harness, which is no agent here, is never jailed and owns no chat", () => {
    registry();
    expect(accessTable(null, false)).toEqual({
      main: "visible",
      writer: "visible",
      support: "hidden",
      kiosk: "hidden",
    });
  });

  it("an unreadable registry leaves main only its own chats, fenced", () => {
    fs.writeFileSync(configPath, '{"agents": {"list": [{"id": "support", "sandbox": {"mo');
    for (const optIn of [false, true]) {
      expect(accessTable("main", optIn)).toEqual({
        main: "fenced",
        writer: "hidden",
        support: "hidden",
        kiosk: "hidden",
      });
    }
  });
});
