import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleSubagentsCommand } from "../auto-reply/reply/commands-subagents.js";
import type { HandleCommandsParams } from "../auto-reply/reply/commands-types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { deviceHandlers } from "../gateway/server-methods/devices.js";
import type { GatewayRequestHandlerOptions } from "../gateway/server-methods/types.js";
import {
  collectSessionExecOverrideFindings,
  collectStoredThreadBindingFindings,
} from "../security/audit-extra.sync.js";
import {
  listSessionExecOverrides,
  listStoredThreadBindings,
  unbindStoredThreadBinding,
} from "./channel-state-review.js";
import {
  MAX_PHONE_ARM_DURATION_MS,
  disarmPhoneControlState,
  readPhoneControlPublicStatus,
  resolvePhoneControlStatePath,
} from "./phone-control-state.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("phone-control-state", () => {
  it("caps legacy indefinite arm files at 24h and disarms cleanly", async () => {
    const stateDir = makeTempDir("p1-phone-state-");
    const statePath = resolvePhoneControlStatePath(stateDir);
    await fsp.mkdir(path.dirname(statePath), { recursive: true });
    const armedAtMs = 1_700_000_000_000;
    await fsp.writeFile(
      statePath,
      JSON.stringify({
        version: 2,
        armedAtMs,
        expiresAtMs: null,
        group: "writes",
        armedCommands: ["sms.send"],
        addedToAllow: ["sms.send"],
        removedFromDeny: ["sms.send"],
      }),
      "utf8",
    );

    const active = await readPhoneControlPublicStatus(stateDir, armedAtMs + 60_000);
    expect(active).toEqual({
      armed: true,
      group: "writes",
      armedAtMs,
      expiresAtMs: armedAtMs + MAX_PHONE_ARM_DURATION_MS,
      armedCommands: ["sms.send"],
    });

    const expired = await readPhoneControlPublicStatus(stateDir, armedAtMs + MAX_PHONE_ARM_DURATION_MS + 1);
    expect(expired).toBeUndefined();

    let cfg: PlayerOneConfig = {
      gateway: {
        nodes: {
          allowCommands: ["sms.send", "location.get"],
          denyCommands: [],
        },
      },
    };
    const res = await disarmPhoneControlState(stateDir, {
      loadCfg: () => cfg,
      writeCfg: async (next) => {
        cfg = next;
      },
    });
    expect(res).toEqual({
      changed: true,
      removed: ["sms.send"],
      restored: ["sms.send"],
    });
    expect(cfg.gateway?.nodes?.allowCommands).toEqual(["location.get"]);
    expect(cfg.gateway?.nodes?.denyCommands).toEqual(["sms.send"]);
    expect(fs.existsSync(statePath)).toBe(false);
  });
});

describe("channel-state-review and audit checks", () => {
  it("lists and unbinds stored channel thread bindings and reports audit findings", async () => {
    const stateDir = makeTempDir("p1-channel-review-");
    const tgDir = path.join(stateDir, "telegram");
    fs.mkdirSync(tgDir, { recursive: true });
    fs.writeFileSync(
      path.join(tgDir, "thread-bindings-default.json"),
      JSON.stringify({
        version: 1,
        bindings: [
          {
            accountId: "default",
            conversationId: "1001:topic:42",
            targetKind: "subagent",
            targetSessionKey: "agent:main:main",
            boundBy: "999999",
            boundAt: 1_700_000_000_000,
            idleTimeoutMs: 0,
            maxAgeMs: 0,
          },
        ],
      }),
      "utf8",
    );

    const cfg: PlayerOneConfig = {
      commands: { ownerAllowFrom: ["telegram:111111"] },
      channels: { telegram: { botToken: "test" } },
    };

    const bindings = listStoredThreadBindings({ stateDir, cfg });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      channel: "telegram",
      accountId: "default",
      conversationId: "1001:topic:42",
      targetSessionKey: "agent:main:main",
      boundBy: "999999",
      isOwnerBound: false,
      isKnownNonOwner: true,
      targetsMain: true,
      indefinite: true,
    });

    // When no owner is named for that channel, do not flag the tie as non-owner (still listed & undoable).
    const noOwnerBindings = listStoredThreadBindings({
      stateDir,
      cfg: { channels: { telegram: { botToken: "test" } } },
    });
    expect(noOwnerBindings).toHaveLength(1);
    expect(noOwnerBindings[0]).toMatchObject({
      isOwnerBound: false,
      isKnownNonOwner: false,
    });

    // When boundBy is missing, do not flag as non-owner even when an owner is named.
    fs.writeFileSync(
      path.join(tgDir, "thread-bindings-default.json"),
      JSON.stringify({
        version: 1,
        bindings: [
          {
            accountId: "default",
            conversationId: "1001:topic:42",
            targetKind: "subagent",
            targetSessionKey: "agent:main:main",
            boundAt: 1_700_000_000_000,
          },
        ],
      }),
      "utf8",
    );
    const missingSetter = listStoredThreadBindings({ stateDir, cfg });
    expect(missingSetter).toHaveLength(1);
    expect(missingSetter[0]).toMatchObject({
      isOwnerBound: false,
      isKnownNonOwner: false,
    });

    // Restore original fixture for audit and unbind assertions.
    fs.writeFileSync(
      path.join(tgDir, "thread-bindings-default.json"),
      JSON.stringify({
        version: 1,
        bindings: [
          {
            accountId: "default",
            conversationId: "1001:topic:42",
            targetKind: "subagent",
            targetSessionKey: "agent:main:main",
            boundBy: "999999",
            boundAt: 1_700_000_000_000,
            idleTimeoutMs: 0,
            maxAgeMs: 0,
          },
        ],
      }),
      "utf8",
    );

    const findings = collectStoredThreadBindingFindings(cfg, stateDir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.checkId).toBe("security.channels.stored_thread_bindings");
    expect(findings[0]?.severity).toBe("warn");
    expect(findings[0]?.detail).toContain("telegram:1001:topic:42");

    const unbound = await unbindStoredThreadBinding({
      stateDir,
      channel: "telegram",
      accountId: "default",
      conversationId: "1001:topic:42",
    });
    expect(unbound.removed).toBe(true);
    expect(listStoredThreadBindings({ stateDir, cfg })).toHaveLength(0);
  });

  it("lists loosened session exec overrides and reports audit findings", () => {
    const stateDir = makeTempDir("p1-exec-review-");
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "sessions.json"),
      JSON.stringify({
        "agent:main:telegram:direct:999": {
          sessionId: "sess-1",
          updatedAt: 1_700_000_000_000,
          execHost: "gateway",
          execSecurity: "full",
          execAsk: "off",
        },
        "agent:main:main": {
          sessionId: "sess-2",
          updatedAt: 1_700_000_000_000,
          execHost: "sandbox",
          execSecurity: "deny",
          execAsk: "always",
        },
        "agent:main:discord:direct:555": {
          sessionId: "sess-3",
          updatedAt: 1_700_000_000_000,
          execSecurity: "allowlist",
        },
        "agent:main:slack:direct:444": {
          sessionId: "sess-4",
          updatedAt: 1_700_000_000_000,
          execNode: "iphone-1",
        },
      }),
      "utf8",
    );

    const overrides = listSessionExecOverrides({ stateDir });
    expect(overrides).toHaveLength(4);
    expect(overrides.find((o) => o.sessionKey === "agent:main:telegram:direct:999")?.loosened).toBe(true);
    expect(overrides.find((o) => o.sessionKey === "agent:main:discord:direct:555")?.loosened).toBe(true);
    expect(overrides.find((o) => o.sessionKey === "agent:main:slack:direct:444")?.loosened).toBe(true);
    expect(overrides.find((o) => o.sessionKey === "agent:main:main")?.loosened).toBe(false);

    const findings = collectSessionExecOverrideFindings(stateDir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.checkId).toBe("security.sessions.exec_overrides");
    expect(findings[0]?.severity).toBe("warn");
    expect(findings[0]?.detail).toContain("agent:main:telegram:direct:999");
    expect(findings[0]?.detail).toContain("agent:main:discord:direct:555");
    expect(findings[0]?.detail).toContain("agent:main:slack:direct:444");
  });

  it("discovers, audits, and unbinds depth-4 Matrix persisted thread-bindings.json files", async () => {
    const stateDir = makeTempDir("p1-matrix-review-");
    const matrixAccountDir = path.join(
      stateDir,
      "matrix",
      "accounts",
      "default",
      "matrix.example.org__bot",
      "abcdef123456",
    );
    fs.mkdirSync(matrixAccountDir, { recursive: true });
    fs.writeFileSync(
      path.join(matrixAccountDir, "thread-bindings.json"),
      JSON.stringify({
        version: 1,
        bindings: [
          {
            accountId: "default",
            conversationId: "$thread-evt-1",
            targetKind: "acp",
            targetSessionKey: "agent:main:main",
            boundBy: "@guest:matrix.example.org",
            boundAt: 1_700_000_000_000,
            idleTimeoutMs: 0,
          },
        ],
      }),
      "utf8",
    );

    const cfg: PlayerOneConfig = {
      commands: { ownerAllowFrom: ["matrix:@owner:matrix.example.org"] },
      channels: { matrix: {} },
    };

    const bindings = listStoredThreadBindings({ stateDir, cfg });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      channel: "matrix",
      accountId: "default",
      conversationId: "$thread-evt-1",
      isOwnerBound: false,
      isKnownNonOwner: true,
      targetsMain: true,
      indefinite: true,
    });

    const findings = collectStoredThreadBindingFindings(cfg, stateDir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.detail).toContain("matrix:$thread-evt-1");

    const unbound = await unbindStoredThreadBinding({
      stateDir,
      channel: "matrix",
      accountId: "default",
      conversationId: "$thread-evt-1",
    });
    expect(unbound.removed).toBe(true);
    expect(listStoredThreadBindings({ stateDir, cfg })).toHaveLength(0);
  });

  it("allows an owner to list and unbind stored bindings via /unfocus", async () => {
    const stateDir = makeTempDir("p1-unfocus-cmd-");
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      const tgDir = path.join(stateDir, "telegram");
      fs.mkdirSync(tgDir, { recursive: true });
      fs.writeFileSync(
        path.join(tgDir, "thread-bindings-default.json"),
        JSON.stringify({
          version: 1,
          bindings: [
            {
              accountId: "default",
              conversationId: "2002:topic:7",
              targetKind: "subagent",
              targetSessionKey: "agent:main:subagent:abc",
              boundBy: "777",
              boundAt: 1_700_000_000_000,
            },
          ],
        }),
        "utf8",
      );

      const baseParams = (body: string, senderIsOwner: boolean): HandleCommandsParams =>
        ({
          cfg: {
            commands: { ownerAllowFrom: ["telegram:111"] },
            channels: { telegram: { botToken: "test" } },
          },
          ctx: {
            Provider: "telegram",
            Surface: "telegram",
            OriginatingChannel: "telegram",
          },
          command: {
            channel: "telegram",
            surface: "telegram",
            senderId: senderIsOwner ? "111" : "777",
            senderIsOwner,
            isAuthorizedSender: true,
            commandBodyNormalized: body,
          },
          sessionKey: "agent:main:main",
          agentId: "main",
        }) as unknown as HandleCommandsParams;

      const listRes = await handleSubagentsCommand(baseParams("/unfocus list", true), true);
      expect(listRes?.reply?.text).toContain("telegram:2002:topic:7");

      const unbindRes = await handleSubagentsCommand(baseParams("/unfocus telegram:2002:topic:7", true), true);
      expect(unbindRes?.reply?.text).toContain("Unbound 1 stored binding");
      expect(listStoredThreadBindings({ stateDir, cfg: {} })).toHaveLength(0);
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  });

  it("refuses device.phoneControl.lock and session review RPCs without direct operator admin", async () => {
    for (const method of [
      "device.phoneControl.lock",
      "sessions.bindings.list",
      "sessions.bindings.unbind",
      "sessions.execOverrides.list",
    ] as const) {
      let okVal: boolean | undefined;
      let errMsg: string | undefined;
      await deviceHandlers[method]({
        req: { type: "req", id: "1", method, params: {} },
        params: {},
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.write"],
            client: { id: "player-one-control-ui", mode: "webchat" },
          },
        },
        isWebchatConnect: () => true,
        respond: (ok: boolean, _payload: unknown, err?: { message?: string }) => {
          okVal = ok;
          errMsg = err?.message;
        },
        context: {} as GatewayRequestHandlerOptions["context"],
      } as unknown as GatewayRequestHandlerOptions);
      expect(okVal).toBe(false);
      expect(errMsg).toContain("operator admin");
    }
  });

  it("allows direct operator admin web app and paired Sidekick mobile clients on session review RPCs", async () => {
    const stateDir = makeTempDir("p1-admin-rpc-");
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      for (const clientInfo of [
        { id: "player-one-control-ui", mode: "webchat" },
        { id: "player-one-ios", mode: "ui" },
      ] as const) {
        let okVal: boolean | undefined;
        await deviceHandlers["sessions.bindings.list"]({
          req: { type: "req", id: "2", method: "sessions.bindings.list", params: {} },
          params: {},
          client: {
            connect: {
              role: "operator",
              scopes: ["operator.admin"],
              client: clientInfo,
            },
          },
          isWebchatConnect: () => clientInfo.mode === "webchat",
          respond: (ok: boolean) => {
            okVal = ok;
          },
          context: {} as GatewayRequestHandlerOptions["context"],
        } as unknown as GatewayRequestHandlerOptions);
        expect(okVal).toBe(true);
      }
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  });
});
