import "../../auto-reply/reply.directive.directive-behavior.e2e-mocks.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { QueuedSessionInput } from "../../agents/session-input/types.js";
import {
  installDirectiveBehaviorE2EHooks,
  makeWhatsAppDirectiveConfig,
  mockEmbeddedTextResult,
  runEmbeddedPiAgentMock,
  sessionStorePath,
  TEST_MODEL_REF,
  withTempHome,
} from "../../auto-reply/reply.directive.directive-behavior.e2e-harness.js";
import { createAcpSessionMeta } from "../../auto-reply/reply/test-fixtures/acp-runtime.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";

const state = vi.hoisted(() => ({
  cfg: {} as PlayerOneConfig,
  btw: vi.fn(),
  compact: vi.fn(),
  spawn: vi.fn(),
  harness: vi.fn(),
  appendUser: vi.fn(),
  appendAssistant: vi.fn(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => state.cfg,
}));

vi.mock("../../acp/control-plane/manager.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../acp/control-plane/manager.js")>();
  return {
    ...original,
    getAcpSessionManager: () => {
      const manager = original.getAcpSessionManager();
      manager.runTurn = state.harness;
      return manager;
    },
  };
});

vi.mock("../../agents/btw.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/btw.js")>()),
  runBtwSideQuestion: state.btw,
}));

vi.mock("../../agents/compaction-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/compaction-request.js")>()),
  requestSessionCompaction: state.compact,
}));

vi.mock("../../agents/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagent-spawn.js")>()),
  spawnSubagentDirect: state.spawn,
}));

vi.mock("./chat-transcript-append.js", () => ({
  appendUserTranscriptMessage: state.appendUser,
  appendAssistantTranscriptMessage: state.appendAssistant,
}));

const { createComposerCommandRunner } = await import("./chat-queue-executors.js");

const HARNESS_CHAT = "agent:main:harness-queued-1";
const PLAIN_CHAT = "agent:main:plain-queued-1";
const HARNESS_ANSWER = "the harness was not given it";
const QUEUED_HINT = "Send it again when the harness has finished, or use the web chat.";
const OWNER_STEER_PROVENANCE: InputProvenance = {
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "operator",
};
const OTHER_ORIGIN_STEER_PROVENANCE: InputProvenance = {
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "direct",
};
const appProvenance = (origin: "operator" | "api"): InputProvenance => ({
  kind: "external_user",
  sourceChannel: "arc-app",
  origin,
});
const OWNER_ALLOW_FROM = { ownerAllowFrom: ["telegram:1"] };
let nextId = 0;

async function writeDemoSkill(home: string) {
  const dir = path.join(home, "player-one", "skills", "demo-skill");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo skill\n---\n\n# demo-skill\n",
  );
}

async function runQueuedCommand(params: {
  home: string;
  text: string;
  sessionKey?: string;
  steerProvenance?: InputProvenance;
  inputProvenance?: InputProvenance;
  commands?: Record<string, unknown>;
}) {
  const storePath = sessionStorePath(params.home);
  const targetSessionKey = params.sessionKey ?? HARNESS_CHAT;
  await SessionStore.upsert(storePath, HARNESS_CHAT, {
    sessionId: "harness-queued-session-1",
    updatedAt: Date.now(),
    acp: createAcpSessionMeta(),
  });
  await SessionStore.upsert(storePath, PLAIN_CHAT, {
    sessionId: "plain-queued-session-1",
    updatedAt: Date.now(),
  });
  state.cfg = makeWhatsAppDirectiveConfig(
    params.home,
    {
      model: TEST_MODEL_REF,
      models: { [TEST_MODEL_REF]: { alias: "primary" } },
    },
    {
      acp: { enabled: true, dispatch: { enabled: true } },
      session: { store: storePath },
      ...(params.commands ? { commands: params.commands } : {}),
    },
  ) as unknown as PlayerOneConfig;
  mockEmbeddedTextResult("model answer");
  state.harness.mockReset().mockResolvedValue(undefined);
  state.btw.mockReset().mockResolvedValue({ text: "side answer" });
  state.compact.mockReset().mockResolvedValue({ status: "joined", episodeId: "episode-1" });
  state.spawn.mockReset().mockResolvedValue({ status: "accepted", childSessionKey: "agent:main:x", runId: "run-1" });
  state.appendUser.mockReset();
  state.appendAssistant.mockReset();

  const id = ++nextId;
  const item = {
    deliveryId: `deliv-${id}`,
    sessionKey: targetSessionKey,
    idempotencyKey: `idem-${id}`,
    createdAt: Date.now(),
    composerItem: true,
    payload: {
      input: {
        kind: "user",
        text: params.text,
        isSlashCommand: true,
        ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
      },
      ...(params.steerProvenance ? { steerProvenance: params.steerProvenance } : {}),
    },
  } as unknown as QueuedSessionInput;

  const onDispatchStart = vi.fn();
  const runner = createComposerCommandRunner({ loadGatewayModelCatalog: async () => [] });
  await runner(item, new AbortController().signal, onDispatchStart);
  const replies = state.appendAssistant.mock.calls.map((call) => String(call[0]?.message ?? ""));
  return { replies, onDispatchStart, storePath };
}

describe("createComposerCommandRunner on a harness chat", () => {
  installDirectiveBehaviorE2EHooks();

  it("passes on a trusted owner stamp so a queued command runs as the owner", async () => {
    await withTempHome(async (home) => {
      const { replies } = await runQueuedCommand({
        home,
        text: "/btw what is the plan?",
        steerProvenance: OWNER_STEER_PROVENANCE,
      });

      expect(state.btw).toHaveBeenCalledOnce();
      expect(replies).toEqual(["side answer"]);
    });
  });

  it("keeps the owner's queued command with a message in the chat, and answers what to send", async () => {
    await withTempHome(async (home) => {
      const text = "/think high\nwhat is the plan?";
      const { replies } = await runQueuedCommand({ home, text, steerProvenance: OWNER_STEER_PROVENANCE });

      expect(state.appendUser).toHaveBeenCalledOnce();
      expect(state.appendUser.mock.calls[0]?.[0]?.message).toBe(text);
      expect(replies).toEqual([expect.stringContaining("send the command first, then your message")]);
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
      expect(state.harness).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["/btw", "/btw what is the plan?"],
    ["/compact", "/compact"],
    ["/skill", "/skill demo-skill write the plan"],
  ])("keeps an unstamped queued %s outside and says what to do instead", async (_label, text) => {
    await withTempHome(async (home) => {
      await writeDemoSkill(home);
      const { replies } = await runQueuedCommand({ home, text });

      expect(state.btw).not.toHaveBeenCalled();
      expect(state.compact).not.toHaveBeenCalled();
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain(HARNESS_ANSWER);
      expect(replies[0]).toContain(QUEUED_HINT);
    });
  });

  it("ignores a stamp when the row does not meet hasTrustedSteerProvenance", async () => {
    await withTempHome(async (home) => {
      const { replies } = await runQueuedCommand({
        home,
        text: "/btw what is the plan?",
        steerProvenance: OWNER_STEER_PROVENANCE,
        inputProvenance: { kind: "external_user", origin: "api" },
      });

      expect(state.btw).not.toHaveBeenCalled();
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain(HARNESS_ANSWER);
      expect(replies[0]).toContain(QUEUED_HINT);
    });
  });

  it.each([
    ["with no owner list", undefined],
    ["with commands.ownerAllowFrom configured", OWNER_ALLOW_FROM],
  ])("runs a command queued by an app that acts as the owner as the owner's, %s", async (_label, commands) => {
    await withTempHome(async (home) => {
      const { replies, storePath } = await runQueuedCommand({
        home,
        text: "/btw what is the plan?",
        inputProvenance: appProvenance("operator"),
        ...(commands ? { commands } : {}),
      });

      expect(state.btw).toHaveBeenCalledOnce();
      expect(replies).toEqual(["side answer"]);
      expect(SessionStore.get(storePath, HARNESS_CHAT)?.ownerAuthority).toBeUndefined();
    });
  });

  it("gives any other app's queued command to the harness", async () => {
    await withTempHome(async (home) => {
      const { replies } = await runQueuedCommand({
        home,
        text: "/btw what is the plan?",
        inputProvenance: appProvenance("api"),
      });

      expect(state.btw).not.toHaveBeenCalled();
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain(HARNESS_ANSWER);
    });
  });

  it("still answers a queued command that needs no model without a stamp", async () => {
    await withTempHome(async (home) => {
      const { replies } = await runQueuedCommand({
        home,
        text: "/status",
      });

      expect(state.btw).not.toHaveBeenCalled();
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
      expect(replies).toHaveLength(1);
      expect(replies[0]).not.toBe("");
      expect(replies[0]).not.toContain(HARNESS_ANSWER);
    });
  });

  describe("when commands.ownerAllowFrom is configured", () => {
    it.each([
      ["/btw", "/btw what is the plan?"],
      ["/compact", "/compact"],
      ["/skill", "/skill demo-skill write the plan"],
      ["/subagents", "/subagents spawn main write the plan"],
    ] as const)("runs stamped operator %s without minting the session stamp", async (label, text) => {
      await withTempHome(async (home) => {
        await writeDemoSkill(home);
        const { replies, storePath } = await runQueuedCommand({
          home,
          text,
          steerProvenance: OWNER_STEER_PROVENANCE,
          commands: OWNER_ALLOW_FROM,
        });

        if (label === "/btw") {
          expect(state.btw).toHaveBeenCalledOnce();
          expect(replies).toEqual(["side answer"]);
        } else if (label === "/compact") {
          expect(state.compact).toHaveBeenCalledOnce();
        } else if (label === "/skill") {
          expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
          expect(state.harness).toHaveBeenCalledOnce();
          expect(state.harness.mock.calls[0]?.[0]?.text).toContain('Use the "demo-skill" skill');
        } else {
          expect(state.spawn).toHaveBeenCalledOnce();
        }
        expect(SessionStore.get(storePath, HARNESS_CHAT)?.ownerAuthority).toBeUndefined();
      });
    });

    it.each([
      ["without a stamp", undefined],
      ["with a trusted stamp of another origin", OTHER_ORIGIN_STEER_PROVENANCE],
    ] as Array<[string, InputProvenance | undefined]>)(
      "grants no owner authority to a row %s",
      async (_label, steerProvenance) => {
        await withTempHome(async (home) => {
          const harness = await runQueuedCommand({
            home,
            text: "/btw what is the plan?",
            steerProvenance,
            commands: OWNER_ALLOW_FROM,
          });
          expect(state.btw).not.toHaveBeenCalled();
          expect(harness.replies).toHaveLength(1);
          expect(harness.replies[0]).toContain(HARNESS_ANSWER);

          const plain = await runQueuedCommand({
            home,
            sessionKey: PLAIN_CHAT,
            text: "/exec host=node",
            steerProvenance,
            commands: OWNER_ALLOW_FROM,
          });
          expect(SessionStore.get(plain.storePath, PLAIN_CHAT)?.execHost).toBeUndefined();
          expect(SessionStore.get(plain.storePath, PLAIN_CHAT)?.ownerAuthority).toBeUndefined();
          expect(plain.replies).toEqual([expect.stringContaining("operator.admin")]);
        });
      },
    );

    it("runs a stamped operator command in an ordinary chat as it does when sent live", async () => {
      await withTempHome(async (home) => {
        const { replies, storePath } = await runQueuedCommand({
          home,
          sessionKey: PLAIN_CHAT,
          text: "/btw what is the plan?",
          steerProvenance: OWNER_STEER_PROVENANCE,
          commands: OWNER_ALLOW_FROM,
        });

        expect(state.btw).toHaveBeenCalledOnce();
        expect(replies).toEqual(["side answer"]);
        expect(SessionStore.get(storePath, PLAIN_CHAT)?.ownerAuthority).toBeUndefined();
      });
    });
  });
});
