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
});
