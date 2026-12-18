/**
 * Post-Allow turn-origin tests across real operator and non-operator session key
 * shapes (channel DMs, browser voice chats, real telephony calls, groups,
 * contacts, hosted chats, and dashboard `aa:` chats).
 *
 * Uses the real session store, real `createPermissionRequestHost` /
 * `permission.request.resolve`, real `narrowNoticeOriginForSession` /
 * `readTurnOrigin` / `withSessionPassOnMark`, real `startVoiceSession` /
 * `endVoiceSession`, and the real outside-turn dispatch gate
 * (`checkOutsideTurnToolCall` on `routing`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetSessionLastTurnsForTests } from "../agents/pi-embedded-runner/run/session-last-turn.js";
import { systemInputProvenance } from "../agents/session-input/system-input-provenance.js";
import type { SessionSystemInput } from "../agents/session-input/types.js";
import { registerChannelChatOwnerCheck, withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { checkOutsideTurnToolCall, OUTSIDE_TURN_ERROR_CODE } from "../agents/tools/policy/outside-turn-gate.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type PlayerOneConfig,
} from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import { createPermissionRequestHandlers } from "../gateway/server-methods/permission-requests.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { endVoiceSession, startVoiceSession } from "../voice/sessions.js";
import { TELEPHONY_TRANSPORT } from "../voice/telephony/entries.js";
import { createPermissionRequestHost } from "./host.js";
import {
  configurePermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  type PermissionRequestAgent,
  type PermissionRequestHost,
} from "./registry.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

const AGENTS: Record<string, PermissionRequestAgent> = {
  main: { id: "main", name: "Nova", sandboxed: false },
  helper: { id: "helper", name: "Helper", sandboxed: false },
  publicbot: { id: "publicbot", name: "PublicBot", sandboxed: true },
};

type CapturedTurn = {
  sessionKey: string;
  input: SessionSystemInput;
};

let tmpDir = "";
let runCounter = 0;
let captured: CapturedTurn[] = [];
const liveVoiceKeys: string[] = [];

function nextId(prefix: string): string {
  runCounter += 1;
  return `${prefix}-${runCounter}`;
}

function writeConfig(cfg: PlayerOneConfig): void {
  const cfgPath = path.join(tmpDir, "1p.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot(cfg);
}

async function seedSessionRow(agentId: string, sessionKey: string, entry: Partial<SessionEntry> = {}): Promise<void> {
  const storePath = resolveStorePath(undefined, { agentId });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const sessionId = entry.sessionId ?? `sess-${nextId("s")}`;
  const sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  await updateSessionStore(storePath, "test:seed-allow-session-row", (store) => {
    store[sessionKey] = {
      sessionId,
      updatedAt: Date.now(),
      sessionFile,
      ...entry,
    };
  });
}

const WEB_UI_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      mode: "webchat",
      version: "1.0.0",
      platform: "web",
    },
  },
} as GatewayClient;

function makeHost(): PermissionRequestHost {
  const realHost = createPermissionRequestHost({
    appendSystemEntry: async () => {},
    deliverSystemSessionInput: async (params) => {
      captured.push({ sessionKey: params.sessionKey, input: params.input });
    },
    log: { info: () => {}, warn: () => {} },
  });
  return {
    ...realHost,
    describeAgent: async (id) => AGENTS[id] ?? null,
    apply: async () => {},
  };
}

async function raiseAndApproveInChat(sessionKey: string, agentId = "main") {
  captured = [];
  const raised = await raisePermissionRequest({
    requesterId: agentId,
    targetId: "helper",
    change: { kind: "tools", allow: ["web_fetch"] },
    reason: "Allow follow-up check",
    sessionKey,
  });
  expect(raised.ok).toBe(true);
  if (!raised.ok) {
    throw new Error(raised.reason);
  }
  const handlers = createPermissionRequestHandlers();
  let resolveOk = false;
  await handlers["permission.request.resolve"]?.({
    params: { id: raised.record.id, decision: "approve" },
    client: WEB_UI_CLIENT,
    respond: (ok: boolean) => {
      resolveOk = ok;
    },
    context: {},
  } as never);
  expect(resolveOk).toBe(true);
  expect(captured).toHaveLength(1);
  const delivered = captured[0];
  const { inputProvenance } = systemInputProvenance(delivered.input);
  const turnOrigin = withSessionPassOnMark(
    readTurnOrigin({
      sessionKey: delivered.sessionKey,
      inputProvenance,
      inputSystemEntry: {
        type: delivered.input.type,
        text: delivered.input.text,
        data: delivered.input.data,
      },
    }),
    delivered.sessionKey,
  );
  const runId = nextId("run");
  holdRunTurnOrigin(runId, turnOrigin, delivered.sessionKey);
  const routingVerdict = checkOutsideTurnToolCall({
    toolName: "routing",
    runId,
    agentId,
    sessionKey: delivered.sessionKey,
  });
  return { delivered, turnOrigin, routingVerdict };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-allow-keys-"));
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  setOrchestrationDbPathForTests(":memory:");
  writeConfig({
    agents: {
      list: [{ id: "main", default: true }, { id: "helper" }, { id: "publicbot", sandbox: { mode: "all" } }],
    },
  });
  captured = [];
  liveVoiceKeys.length = 0;
  resetPermissionRequestsForTests();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  registerChannelChatOwnerCheck(() => false);
  configurePermissionRequests(makeHost());
});

afterEach(() => {
  for (const sessionKey of liveVoiceKeys.splice(0)) {
    endVoiceSession({ sessionKey });
  }
  registerChannelChatOwnerCheck(() => false);
  resetPermissionRequestsForTests();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  if (PREV_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
  }
  if (PREV_CONFIG_PATH === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("post-Allow turn origin across real session key shapes", () => {
  it("keeps routing allowed in an unrecorded verified operator Telegram DM", async () => {
    const key = "agent:main:telegram:default:direct:owner-tg";
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
    await seedSessionRow("main", key);

    const { delivered, turnOrigin, routingVerdict } = await raiseAndApproveInChat(key);
    expect(delivered.input.origin).toBe("operator");
    expect(turnOrigin.origin).toBe("operator");
    expect(turnOrigin.sessionRefused).toBeUndefined();
    expect(routingVerdict).toEqual({ allowed: true });
  });

  it("fails closed on a Telegram DM when channelChatOwnerCheck returns false or throws", async () => {
    const key = "agent:main:telegram:default:direct:owner-tg";
    await seedSessionRow("main", key);
    const { delivered, routingVerdict } = await raiseAndApproveInChat(key);
    expect(delivered.input.origin).toBeUndefined();
    expect(routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });

    registerChannelChatOwnerCheck(() => {
      throw new Error("channel plugin not ready");
    });
    const thrownResult = await raiseAndApproveInChat(key);
    expect(thrownResult.delivered.input.origin).toBeUndefined();
    expect(thrownResult.routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });
  });

  it("refuses routing after Allow in a contact DM, stranger DM, group chat, email/IRC DM, and hosted session", async () => {
    registerChannelChatOwnerCheck(
      (chat) =>
        (chat.channel === "telegram" && chat.peerId === "owner-tg") ||
        chat.channel === "email" ||
        chat.channel === "irc",
    );

    const cases = [
      { label: "contact Telegram DM", key: "agent:main:telegram:default:direct:contact-1" },
      { label: "stranger WhatsApp DM", key: "agent:main:whatsapp:default:direct:stranger-9" },
      { label: "Telegram group chat", key: "agent:main:telegram:group:-100123456" },
      { label: "email DM (non-operator channel)", key: "agent:main:email:inbox:direct:owner@example.com" },
      { label: "IRC DM (non-operator channel)", key: "agent:main:irc:default:direct:owner-irc" },
      { label: "hosted A2A session", key: "agent:main:a2a:hosted-session-1" },
    ];

    for (const testCase of cases) {
      await seedSessionRow("main", testCase.key);
      const { routingVerdict } = await raiseAndApproveInChat(testCase.key);
      expect(routingVerdict, `${testCase.label} must refuse routing`).toMatchObject({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
      });
    }
  });

  it("keeps existing guards on verified operator Telegram DM (startedBy, spawnedBy, recorded contact origin)", async () => {
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");

    const guardedRows: Array<{ label: string; key: string; entry: Partial<SessionEntry> }> = [
      {
        label: "externally started row",
        key: "agent:main:telegram:acct1:direct:owner-tg",
        entry: { startedBy: "mcp:key-1" },
      },
      {
        label: "agent-created row",
        key: "agent:main:telegram:acct2:direct:owner-tg",
        entry: { spawnedBy: "agent:main:aa:parent" },
      },
      {
        label: "recorded outside origin",
        key: "agent:main:telegram:acct3:direct:owner-tg",
        entry: { messageOrigin: "contact" },
      },
    ];

    for (const row of guardedRows) {
      await seedSessionRow("main", row.key, row.entry);
      const { routingVerdict } = await raiseAndApproveInChat(row.key);
      expect(routingVerdict, `${row.label} must stay outside`).toMatchObject({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
      });
    }
  });

  it("keeps routing allowed in a live browser operator voice chat and in a persisted operator browser voice chat", async () => {
    // 1. Live non-telephony operator browser voice call (unrecorded row).
    const liveKey = "agent:main:voice:browser-live-1";
    await seedSessionRow("main", liveKey);
    startVoiceSession({
      agentId: "main",
      sessionKey: liveKey,
      callId: "browser-live-1",
      transport: "webrtc",
      startedByOrigin: "operator",
    });
    liveVoiceKeys.push(liveKey);

    const liveResult = await raiseAndApproveInChat(liveKey);
    expect(liveResult.delivered.input.origin).toBe("operator");
    expect(liveResult.routingVerdict).toEqual({ allowed: true });

    // 2. Ended browser operator voice chat whose row recorded messageOrigin: "operator".
    const endedKey = "agent:main:voice:browser-ended-1";
    await seedSessionRow("main", endedKey, { messageOrigin: "operator" });

    const endedResult = await raiseAndApproveInChat(endedKey);
    expect(endedResult.delivered.input.origin).toBe("operator");
    expect(endedResult.routingVerdict).toEqual({ allowed: true });
  });

  it("refuses routing after Allow in a real phone call (live, ended/stamped, unrecorded, and non-operator browser call)", async () => {
    // 1. Live telephony phone call on :voice: (even if row somehow had operator origin).
    const livePhoneKey = "agent:main:voice:phone-live-1";
    await seedSessionRow("main", livePhoneKey, { messageOrigin: "operator" });
    startVoiceSession({
      agentId: "main",
      sessionKey: livePhoneKey,
      callId: "phone-live-1",
      transport: TELEPHONY_TRANSPORT,
      startedByOrigin: "phone",
    });
    liveVoiceKeys.push(livePhoneKey);
    const livePhone = await raiseAndApproveInChat(livePhoneKey);
    expect(livePhone.delivered.input.origin).toBe("phone");
    expect(livePhone.routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });

    // 2. Ended telephony call stamped messageOrigin: "phone".
    const stampedPhoneKey = "agent:main:voice:phone-ended-1";
    await seedSessionRow("main", stampedPhoneKey, { messageOrigin: "phone" });
    const stampedPhone = await raiseAndApproveInChat(stampedPhoneKey);
    expect(stampedPhone.delivered.input.origin).toBe("phone");
    expect(stampedPhone.routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });

    // 3. Unrecorded :voice: row with no live browser operator call fails closed as phone.
    const unrecordedVoiceKey = "agent:main:voice:phone-legacy-1";
    await seedSessionRow("main", unrecordedVoiceKey);
    const unrecordedVoice = await raiseAndApproveInChat(unrecordedVoiceKey);
    expect(unrecordedVoice.delivered.input.origin).toBe("phone");
    expect(unrecordedVoice.routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });

    // 4. Telephony per-caller chat key.
    const perCallerPhoneKey = "agent:main:telephony:line_1:direct:+15550001111";
    await seedSessionRow("main", perCallerPhoneKey);
    const perCallerPhone = await raiseAndApproveInChat(perCallerPhoneKey);
    expect(perCallerPhone.routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });

    // 5. Non-operator live browser voice call (startedByOrigin: "api").
    const apiVoiceKey = "agent:main:voice:browser-api-1";
    await seedSessionRow("main", apiVoiceKey);
    startVoiceSession({
      agentId: "main",
      sessionKey: apiVoiceKey,
      callId: "browser-api-1",
      transport: "webrtc",
      startedByOrigin: "api",
    });
    liveVoiceKeys.push(apiVoiceKey);
    const apiVoice = await raiseAndApproveInChat(apiVoiceKey);
    expect(apiVoice.delivered.input.origin).toBe("api");
    expect(apiVoice.routingVerdict).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });
  });

  it("keeps dashboard aa: chat unchanged and allowed", async () => {
    const key = "agent:main:aa:dashboard-unchanged-1";
    await seedSessionRow("main", key);

    const { delivered, turnOrigin, routingVerdict } = await raiseAndApproveInChat(key);
    expect(delivered.input.origin).toBe("operator");
    expect(turnOrigin.origin).toBe("operator");
    expect(routingVerdict).toEqual({ allowed: true });
  });
});
