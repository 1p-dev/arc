import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";
import { recordCompactionEdge } from "../compaction-service.js";
import {
  armPostCompactionHold,
  clearPostCompactionHold,
  confirmPostCompactionHold,
  formatPostCompactionCheckPrompt,
  incrementPostCompactionCheckTurns,
  MAX_POST_COMPACTION_CHECK_TURNS,
  readActivePostCompactionHold,
} from "./post-compaction-hold.js";

const MAIN = "agent:main:main";
const ACP = "agent:claude:acp:00000000-0000-4000-8000-000000000001";
const ENGRAM = "agent:engram:sleep:space-1";

let tempRoot: string;
let cfg: PlayerOneConfig;
let prevStateDir: string | undefined;

function row(key: string): SessionEntry | undefined {
  const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key });
  return SessionStore.get(storePath, key);
}

async function seed(key: string, extra: Partial<SessionEntry> = {}): Promise<void> {
  const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key });
  await SessionStore.upsert(storePath, key, {
    sessionId: `sid-${key}`,
    updatedAt: Date.now(),
    ...extra,
  } as SessionEntry);
}

beforeEach(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "post-compaction-hold-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempRoot;
  cfg = {
    agents: {
      defaults: { workspace: path.join(tempRoot, "workspace") },
      list: [{ id: "main", default: true, workspace: path.join(tempRoot, "workspace") }],
    },
    session: { store: path.join(tempRoot, "sessions-{agentId}.json") },
  } as PlayerOneConfig;
  fs.mkdirSync(path.join(tempRoot, "workspace"), { recursive: true });
});

afterEach(() => {
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("post-compaction hold lifecycle", () => {
  it("arms a durable hold when the session has post-compaction pins and is idempotent by operationId", async () => {
    await seed(MAIN, {
      loadedSkills: ["arc-operator-chat"],
      pins: [
        {
          id: "text:11111111",
          kind: "text",
          value: "Re-read working note after compaction.",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
        {
          id: "skill:arc-operator-chat",
          kind: "skill",
          value: "arc-operator-chat",
          triggers: ["pre-compaction", "post-compaction"],
          by: { sessionKey: MAIN },
          at: 2,
        },
        {
          id: "text:22222222",
          kind: "text",
          value: "Only before compaction.",
          triggers: ["pre-compaction"],
          by: { sessionKey: MAIN },
          at: 3,
        },
      ],
    });

    const armed = await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-1" });
    expect(armed).toMatchObject({
      operationId: "op-1",
      pinIds: ["text:11111111", "skill:arc-operator-chat"],
      checkTurns: 0,
    });
    expect(row(MAIN)?.postCompactionHold).toEqual(armed);

    await incrementPostCompactionCheckTurns({ cfg, sessionKey: MAIN, operationId: "op-1" });
    const repeated = await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-1" });
    expect(repeated?.checkTurns).toBe(1);
    expect(row(MAIN)?.postCompactionHold?.checkTurns).toBe(1);
  });

  it("does not arm when the session has no post-compaction pins (including pre-compaction-only pins)", async () => {
    await seed(MAIN, {
      pins: [
        {
          id: "text:22222222",
          kind: "text",
          value: "Only before compaction.",
          triggers: ["pre-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });

    expect(await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-2" })).toBeUndefined();
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("skips ACP harness and Engram sessions", async () => {
    await seed(ACP, {
      acp: { backend: "arc", agent: "claude" } as SessionEntry["acp"],
      pins: [
        {
          id: "text:11111111",
          kind: "text",
          value: "Check",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });
    await seed(ENGRAM, {
      pins: [
        {
          id: "text:22222222",
          kind: "text",
          value: "Check",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });

    expect(await armPostCompactionHold({ cfg, sessionKey: ACP, operationId: "op-acp" })).toBeUndefined();
    expect(await armPostCompactionHold({ cfg, sessionKey: ENGRAM, operationId: "op-eng" })).toBeUndefined();
    expect(row(ACP)?.postCompactionHold).toBeUndefined();
    expect(row(ENGRAM)?.postCompactionHold).toBeUndefined();
  });

  it("refuses confirm with missing pin ids, clears once all are confirmed, and is idempotent when already clear", async () => {
    await seed(MAIN, {
      pins: [
        {
          id: "text:aaaa1111",
          kind: "text",
          value: "Check working note",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
        {
          id: "file:bbbb2222",
          kind: "file",
          value: "working-note.md",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 2,
        },
      ],
    });
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-confirm" });

    const partial = await confirmPostCompactionHold({
      cfg,
      sessionKey: MAIN,
      confirmedPins: ["text:aaaa1111"],
    });
    expect(partial).toMatchObject({
      status: "error",
      action: "confirm",
      reason: "unconfirmed_pins",
      operationId: "op-confirm",
      requiredConfirmedPins: ["text:aaaa1111", "file:bbbb2222"],
      unconfirmedPins: [{ id: "file:bbbb2222", kind: "file", label: "working-note.md" }],
    });
    expect(row(MAIN)?.postCompactionHold).toBeDefined();

    const ok = await confirmPostCompactionHold({
      cfg,
      sessionKey: MAIN,
      confirmedPins: ["text:aaaa1111", "file:bbbb2222"],
    });
    expect(ok).toMatchObject({
      status: "ok",
      action: "confirm",
      operationId: "op-confirm",
      confirmedPins: ["text:aaaa1111", "file:bbbb2222"],
    });
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();

    const again = await confirmPostCompactionHold({
      cfg,
      sessionKey: MAIN,
      confirmedPins: [],
    });
    expect(again).toMatchObject({ status: "ok", action: "confirm", alreadyClear: true });
  });

  it("prunes removed pins and unloaded skills from an active hold and auto-clears when none remain", async () => {
    await seed(MAIN, {
      loadedSkills: ["arc-lead"],
      pins: [
        {
          id: "skill:arc-lead",
          kind: "skill",
          value: "arc-lead",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-prune" });
    expect((await readActivePostCompactionHold({ cfg, sessionKey: MAIN }))?.pins.map((p) => p.id)).toEqual([
      "skill:arc-lead",
    ]);

    // Unload the skill: hold should auto-clear on read.
    const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key: MAIN });
    await SessionStore.update(storePath, MAIN, async () => ({ loadedSkills: [] }));
    expect(await readActivePostCompactionHold({ cfg, sessionKey: MAIN })).toBeUndefined();
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("formats check prompt with tools_load hint only when pins is not loaded", () => {
    const pins = [
      {
        id: "text:aaaa1111",
        kind: "text" as const,
        value: "Check note",
        triggers: ["post-compaction" as const],
        by: { sessionKey: MAIN },
        at: 1,
      },
    ];
    const withoutLoaded = formatPostCompactionCheckPrompt({
      pins,
      attempt: 1,
      maxAttempts: MAX_POST_COMPACTION_CHECK_TURNS,
      pinsToolLoaded: false,
    });
    expect(withoutLoaded).toContain('tools_load({ tools: ["pins"] })');
    expect(withoutLoaded).toContain('pins({ action: "confirm", confirmedPins: ["text:aaaa1111"] })');

    const withLoaded = formatPostCompactionCheckPrompt({
      pins,
      attempt: 2,
      maxAttempts: MAX_POST_COMPACTION_CHECK_TURNS,
      pinsToolLoaded: true,
    });
    expect(withLoaded).not.toContain("tools_load");
    expect(withLoaded).toContain("final check turn");
  });

  it("clearPostCompactionHold clears an active hold cleanly", async () => {
    await seed(MAIN, {
      pins: [
        {
          id: "text:cccc3333",
          kind: "text",
          value: "Check",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-clear" });
    expect(await clearPostCompactionHold({ cfg, sessionKey: MAIN, reason: "check_turn_cap" })).toBe(true);
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("recordCompactionEdge state=completed arms postCompactionHold when post-compaction pins exist", async () => {
    const configPath = path.join(tempRoot, "1p.json");
    fs.writeFileSync(configPath, JSON.stringify(cfg));
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    clearConfigCache();
    try {
      await seed(MAIN, {
        pins: [
          {
            id: "text:dddd4444",
            kind: "text",
            value: "Run post-compaction checklist.",
            triggers: ["post-compaction"],
            by: { sessionKey: MAIN },
            at: 1,
          },
        ],
      });

      recordCompactionEdge({
        sessionKey: MAIN,
        operationId: "op-edge-1",
        state: "completed",
      });

      await vi.waitFor(() => {
        expect(row(MAIN)?.postCompactionHold).toMatchObject({
          operationId: "op-edge-1",
          pinIds: ["text:dddd4444"],
          checkTurns: 0,
        });
      });
    } finally {
      if (prevConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
      }
      clearConfigCache();
    }
  });

  it("never rejects when arming or clearing a stale hold fails, and clears any stale hold", async () => {
    await seed(MAIN, {
      postCompactionHold: {
        operationId: "op-stale",
        armedAt: 1,
        pinIds: ["text:gone"],
        checkTurns: 0,
      },
    });
    const spy = vi.spyOn(SessionStore, "update").mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    try {
      await expect(armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-zero-fail" })).resolves.toBe(
        undefined,
      );
      expect(row(MAIN)?.postCompactionHold).toBeUndefined();
    } finally {
      spy.mockRestore();
    }

    await seed(MAIN, {
      pins: [
        {
          id: "text:eeee5555",
          kind: "text",
          value: "Check after compaction.",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });
    const armSpy = vi.spyOn(SessionStore, "update").mockRejectedValue(new Error("SQLITE_BUSY"));
    try {
      await expect(armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-arm-fail" })).resolves.toBe(
        undefined,
      );
    } finally {
      armSpy.mockRestore();
    }
  });

  it("skips sandboxed sessions and hosted a2a chats", async () => {
    const sandboxCfg = {
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          sandbox: { mode: "all" },
        },
      },
    } as PlayerOneConfig;
    await seed(MAIN, {
      pins: [
        {
          id: "text:ffff6666",
          kind: "text",
          value: "Sandboxed pin.",
          triggers: ["post-compaction"],
          by: { sessionKey: MAIN },
          at: 1,
        },
      ],
    });
    expect(await armPostCompactionHold({ cfg: sandboxCfg, sessionKey: MAIN, operationId: "op-sbx" })).toBeUndefined();
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();

    const a2aKey = "agent:main:a2a:peer-chat";
    await seed(a2aKey, {
      pins: [
        {
          id: "text:ffff7777",
          kind: "text",
          value: "A2A pin.",
          triggers: ["post-compaction"],
          by: { sessionKey: a2aKey },
          at: 1,
        },
      ],
    });
    expect(await armPostCompactionHold({ cfg, sessionKey: a2aKey, operationId: "op-a2a" })).toBeUndefined();
    expect(row(a2aKey)?.postCompactionHold).toBeUndefined();
  });
});
