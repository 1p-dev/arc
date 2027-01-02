import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import type { HarnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { maybeHandleHarnessModelDirective } from "./directive-handling.harness-model.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";

const TOP = fixtureModel("named-flagship");
const SMALL = fixtureModel("named-small");

const mocks = vi.hoisted(() => ({
  maybeHandleHarnessModelDirective: vi.fn<typeof maybeHandleHarnessModelDirective>(),
  harnessChatModels: vi.fn<() => Promise<HarnessChatModels | undefined>>(),
  canChannelSenderPickModel: vi.fn<() => boolean>(),
}));

vi.mock("./directive-handling.harness-model.js", () => ({
  maybeHandleHarnessModelDirective: mocks.maybeHandleHarnessModelDirective,
}));

vi.mock("../../agents/harness-chat-model/chat-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness-chat-model/chat-models.js")>()),
  harnessChatModels: mocks.harnessChatModels,
}));

vi.mock("./directive-handling.shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./directive-handling.shared.js")>()),
  canChannelSenderPickModel: mocks.canChannelSenderPickModel,
}));

import { handleDirectiveOnly } from "./directive-handling.impl.js";
import { parseInlineDirectives } from "./directive-handling.parse.js";

const KEY = "agent:robin:acp:4f1c";

function harnessEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "sid-harness-vis",
    updatedAt: 1,
    acp: {
      backend: "arc",
      agent: "claude",
      runtimeSessionName: KEY,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
      runtimeOptions: { model: TOP.ref },
    },
    ...overrides,
  } as SessionEntry;
}

function makeParams(overrides: Partial<HandleDirectiveOnlyParams> = {}): HandleDirectiveOnlyParams {
  const entry = overrides.sessionEntry ?? harnessEntry();
  const key = overrides.sessionKey ?? KEY;
  return {
    cfg: {} as PlayerOneConfig,
    directives: parseInlineDirectives(`/model ${SMALL.ref}`),
    sessionEntry: entry,
    sessionStore: { [key]: entry },
    sessionKey: key,
    storePath: "/store/sessions.json",
    elevatedEnabled: false,
    elevatedAllowed: false,
    defaultProvider: TOP.provider,
    defaultModel: TOP.id,
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
    allowedModelKeys: new Set([TOP.ref, SMALL.ref]),
    allowedModelCatalog: [],
    resetModelOverride: false,
    provider: TOP.provider,
    model: TOP.id,
    initialModelLabel: TOP.ref,
    formatModelSwitchEvent: (label) => label,
    surface: "discord",
    senderIsOwner: false,
    isGroup: false,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.maybeHandleHarnessModelDirective.mockReset();
  mocks.maybeHandleHarnessModelDirective.mockResolvedValue({ text: "ok" });
  mocks.harnessChatModels.mockReset();
  mocks.harnessChatModels.mockResolvedValue({
    agentId: "robin",
    harness: "claude",
    models: [TOP.ref, SMALL.ref],
    source: "arc",
    running: TOP.ref,
    agentDefault: TOP.ref,
  });
  mocks.canChannelSenderPickModel.mockReset();
  mocks.canChannelSenderPickModel.mockReturnValue(true);
});

describe("handleDirectiveOnly harness account visibility wiring", () => {
  it("keeps account, who-pays, and refusal details for owner direct web chats, non-main sandbox owner chats, threads, and unowned local DMs", async () => {
    // Owner direct Web UI coding-harness chat under agents.defaults.sandbox.mode = "non-main".
    await handleDirectiveOnly(
      makeParams({
        cfg: { agents: { defaults: { sandbox: { mode: "non-main" } } } } as PlayerOneConfig,
        surface: "webchat",
        senderIsOwner: true,
        fromOperator: true,
        sessionKey: KEY,
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );

    // Owner direct channel chat + thread inheriting its pin under sandbox mode "non-main".
    mocks.maybeHandleHarnessModelDirective.mockClear();
    await handleDirectiveOnly(
      makeParams({
        cfg: {
          commands: { ownerAllowFrom: ["discord:owner-1"] },
          agents: { defaults: { sandbox: { mode: "non-main" } } },
        } as PlayerOneConfig,
        surface: "discord",
        senderIsOwner: true,
        fromOperator: true,
        sessionKey: "agent:robin:discord:direct:owner-1:thread:t-9",
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );

    // Direct local channel DM when NO owner is named (commands.ownerAllowFrom unset): unchanged.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    await handleDirectiveOnly(
      makeParams({
        cfg: {} as PlayerOneConfig,
        surface: "telegram",
        senderIsOwner: false,
        sessionKey: "agent:robin:telegram:direct:admin-ch",
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );
  });

  it("passes hideAccount for group chats, sandboxed/hosted/software non-owner chats, and channel-only admins when ownerAllowFrom is configured", async () => {
    // Group chat hides account even for owner.
    await handleDirectiveOnly(
      makeParams({
        surface: "discord",
        senderIsOwner: true,
        fromOperator: true,
        isGroup: true,
        sessionKey: "agent:robin:discord:group:g-1",
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.objectContaining({ hideAccount: true }),
    );

    // Non-owner sandboxed chat hides account even when ownerAllowFrom is unset.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    await handleDirectiveOnly(
      makeParams({
        cfg: { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig,
        surface: "telegram",
        senderIsOwner: false,
        sessionKey: "agent:robin:telegram:direct:visitor-1",
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.objectContaining({ hideAccount: true }),
    );

    // Software chat hides account even when ownerAllowFrom is unset.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    await handleDirectiveOnly(
      makeParams({
        cfg: {} as PlayerOneConfig,
        surface: "webchat",
        senderIsOwner: false,
        sessionKey: "agent:robin:software:app-1",
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.objectContaining({ hideAccount: true }),
    );

    // Channel-only admin with commands.ownerAllowFrom configured: /model read-only status hides account.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    await handleDirectiveOnly(
      makeParams({
        cfg: { commands: { ownerAllowFrom: ["telegram:owner-1"] } } as PlayerOneConfig,
        directives: parseInlineDirectives("/model status"),
        surface: "telegram",
        senderIsOwner: false,
        sessionKey: "agent:robin:telegram:direct:admin-ch",
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.objectContaining({ hideAccount: true }),
    );
  });

  it("keeps owner view with production accountChat for web, named-owner plain/thread DMs under sandbox, cron, and closed unowned DMs; hides on open DMs", async () => {
    // 1. Web app turn with production accountChat.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    await handleDirectiveOnly(
      makeParams({
        cfg: { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig,
        surface: "webchat",
        senderIsOwner: true,
        fromOperator: true,
        sessionKey: KEY,
        accountChat: { forOwner: true, sandboxed: true, sessionKey: KEY, isGroup: false },
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );

    // 2. Named-owner plain direct chat under sandbox.mode: "all" with production accountChat.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    const namedDmKey = "agent:robin:telegram:default:direct:owner-1";
    await handleDirectiveOnly(
      makeParams({
        cfg: {
          commands: { ownerAllowFrom: ["telegram:owner-1"] },
          channels: { telegram: { dmPolicy: "open" } },
          agents: { defaults: { sandbox: { mode: "all" } } },
        } as PlayerOneConfig,
        surface: "telegram",
        senderIsOwner: true,
        fromOperator: true,
        sessionKey: namedDmKey,
        accountChat: { forOwner: true, sandboxed: true, sessionKey: namedDmKey, isGroup: false, chatType: "direct" },
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );

    // 3. Scheduled job (cron) with production accountChat.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    const cronKey = "agent:robin:cron:daily";
    await handleDirectiveOnly(
      makeParams({
        cfg: { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig,
        surface: "webchat",
        senderIsOwner: true,
        sessionKey: cronKey,
        accountChat: { forOwner: true, sandboxed: true, sessionKey: cronKey, isGroup: false },
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );

    // 4. Closed unnamed-owner local DM with canonical account-scoped key keeps account details.
    mocks.maybeHandleHarnessModelDirective.mockClear();
    const closedDmKey = "agent:robin:telegram:default:direct:12345";
    await handleDirectiveOnly(
      makeParams({
        cfg: { channels: { telegram: { dmPolicy: "pairing" } } } as PlayerOneConfig,
        surface: "telegram",
        senderIsOwner: false,
        sessionKey: closedDmKey,
        accountChat: { forOwner: false, sandboxed: false, sessionKey: closedDmKey, isGroup: false, chatType: "direct" },
      }),
    );
    expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hideAccount: true }),
    );

    // 5. Open-DM unnamed-owner local channels (top-level, Telegram direct["*"], Discord mixed merge, Google Chat default) hide account details.
    for (const [surface, sessionKey, cfg] of [
      [
        "telegram",
        "agent:robin:telegram:default:direct:visitor-1",
        { channels: { telegram: { dmPolicy: "open" } } } as PlayerOneConfig,
      ],
      [
        "telegram",
        "agent:robin:telegram:default:direct:visitor-2",
        { channels: { telegram: { dmPolicy: "pairing", direct: { "*": { dmPolicy: "open" } } } } } as PlayerOneConfig,
      ],
      [
        "discord",
        "agent:robin:discord:bot1:direct:visitor-3",
        {
          channels: { discord: { dmPolicy: "open", accounts: { bot1: { dm: { policy: "pairing" } } } } },
        } as PlayerOneConfig,
      ],
      [
        "googlechat",
        "agent:robin:googlechat:support:direct:visitor-4",
        {
          channels: { googlechat: { accounts: { default: { dm: { policy: "open" } }, support: {} } } },
        } as PlayerOneConfig,
      ],
    ] as const) {
      mocks.maybeHandleHarnessModelDirective.mockClear();
      await handleDirectiveOnly(
        makeParams({
          cfg,
          surface,
          senderIsOwner: false,
          sessionKey,
          accountChat: { forOwner: false, sandboxed: false, sessionKey, isGroup: false, chatType: "direct" },
        }),
      );
      expect(mocks.maybeHandleHarnessModelDirective).toHaveBeenLastCalledWith(
        expect.objectContaining({ hideAccount: true }),
      );
    }
  });
});
